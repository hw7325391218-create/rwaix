import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import dnsCallback from "node:dns";
import dns from "node:dns/promises";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { createServer, type AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { DataIntegrityProof } from "@digitalbazaar/data-integrity";
import { cryptosuite as eddsaRdfc2022 } from "@digitalbazaar/eddsa-rdfc-2022-cryptosuite";
import { base58btc } from "@rwaix/identity";
import { emptyBitstring, encodeBitstring, setBit } from "@rwaix/status-list";
import jsigs from "jsonld-signatures";
import { assertIssuerGuarded, issueCredential, issueWithSuite, loadIssuers, startVcApi, verifyCredentialDocument, verifyIssuedCredential, verifyPresentationDocument, type IssuerProfile } from "../src/index.js";
import { DocumentContexts } from "../src/contexts.js";
import { clientOf, secondsToWait } from "../src/limits.js";
import { documentLoader } from "../src/loader.js";
import { judgeStatements } from "../src/statements.js";
import { prepareCredential } from "../src/validate.js";
import { resolveTo, serve, setEnv } from "./support.js";

type Json = Record<string, unknown>;
const V2 = "https://www.w3.org/ns/credentials/v2";
const CREDENTIALS = "https://www.w3.org/2018/credentials#";
const LIST = "https://status.example/1";
const document = (more: Json = {}): Json => ({ "@context": [V2], type: ["VerifiableCredential"], credentialSubject: { id: "did:example:s" }, ...more });

/** An issuer with a key of its own. The seeds here are for tests only. */
async function issuer(t: TestContext, seed: string): Promise<IssuerProfile> {
  const before = process.env.RWAIX_VC_EDDSA_SEED_HEX;
  setEnv(t, { RWAIX_VC_EDDSA_SEED_HEX: seed.repeat(32) });
  const { eddsa } = await loadIssuers();
  if (before === undefined) delete process.env.RWAIX_VC_EDDSA_SEED_HEX;
  else process.env.RWAIX_VC_EDDSA_SEED_HEX = before;
  return eddsa;
}

const entry = (more: Json = {}): Json => ({ type: "BitstringStatusListEntry", statusPurpose: "revocation", statusListIndex: "5", statusListCredential: LIST, ...more });

function encoded(...set: number[]): string {
  const bits = emptyBitstring();
  for (const index of set) setBit(bits, index, true);
  return encodeBitstring(bits);
}

function statusList(profile: IssuerProfile, encodedList: string, more: Json = {}, subject: Json = {}): Promise<Json> {
  return issueCredential(profile, document({
    id: LIST, type: ["VerifiableCredential", "BitstringStatusListCredential"],
    credentialSubject: { id: `${LIST}#list`, type: "BitstringStatusList", statusPurpose: "revocation", encodedList, ...subject }, ...more,
  }));
}

/** A presentation of these credentials by the holder with the given key. */
async function present(holder: IssuerProfile, ...credentials: unknown[]): Promise<Json> {
  const presentation = { "@context": [V2], type: ["VerifiablePresentation"], verifiableCredential: credentials };
  const suite = new DataIntegrityProof({ signer: holder.signer, cryptosuite: eddsaRdfc2022 });
  const purpose = new jsigs.purposes.AuthenticationProofPurpose({ challenge: "c" });
  suite.proof = { "@context": presentation["@context"] };
  const { "@context": _context, ...proof } = await suite.createProof({ document: presentation, purpose, documentLoader });
  return { ...presentation, proof };
}

async function api(t: TestContext) {
  const started = await startVcApi({ port: 0 });
  t.after(() => { started.server.close(); started.server.closeAllConnections(); });
  return async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${started.port}/vc-api${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: response.status, headers: response.headers, body: await response.json() as Json };
  };
}

test("a related resource is read from the address that was checked, even if DNS changes its answer", { timeout: 20_000 }, async (t) => {
  let reached = 0;
  const internal = createServer((socket) => { reached += 1; socket.destroy(); }).listen(0, "127.0.0.1");
  await once(internal, "listening");
  t.after(() => { internal.close(); });
  // The first answer is public. Every later one points to the internal server, also for sockets that ask on their own.
  const lookup = t.mock.method(dns, "lookup", async () => [{ address: lookup.mock.callCount() === 0 ? "203.0.113.7" : "127.0.0.1", family: 4 }]);
  t.mock.method(dnsCallback, "lookup", (_host: string, options: { all?: boolean }, done: (...result: unknown[]) => void) => {
    if (options.all) done(null, [{ address: "127.0.0.1", family: 4 }]);
    else done(null, "127.0.0.1", 4);
  });
  const used: unknown[] = [];
  const get = https.get;
  t.mock.method(https, "get", (url: URL, options: https.RequestOptions, callback: (response: IncomingMessage) => void) => get(url, {
    ...options,
    // Record the address that the socket is about to use, and stop there.
    lookup: (host, settings, done) => options.lookup!(host, settings, (error, address) => { used.push(address); done(error ?? new Error("stopped"), ""); }),
  }, callback));
  const { port } = internal.address() as AddressInfo;
  const relatedResource = { id: `https://rebind.example:${port}/`, digestSRI: "sha256-x" };
  await assert.rejects(prepareCredential(document({ relatedResource }), "did:example:issuer"));
  assert.equal(reached, 0);
  assert.deepEqual(used, [[{ address: "203.0.113.7", family: 4 }]]);
  assert.equal(lookup.mock.callCount(), 1);
});

test("a connection that fails at once is an error of the request and does not end the server", async (t) => {
  // Nobody has this local address, so the socket fails while it is being opened. Without a route to IPv6, the same
  // happens with every IPv6 address.
  const get = https.get;
  t.mock.method(https, "get", (url: URL, options: https.RequestOptions, callback: (response: IncomingMessage) => void) =>
    get(url, { ...options, localAddress: "203.0.113.1" }, callback));
  for (const addresses of [["203.0.113.7"], ["203.0.113.7", "203.0.113.8"]]) {
    resolveTo(t, ...addresses);
    const relatedResource = { id: "https://unreachable.example/", digestSRI: "sha256-x" };
    await assert.rejects(prepareCredential(document({ relatedResource }), "did:example:issuer"), { code: "EADDRNOTAVAIL" });
  }
});

test("related resources are decoded, and redirects, errors and unusual URLs are refused", { timeout: 20_000 }, async (t) => {
  resolveTo(t, "203.0.113.7", "2001:db8::7");
  const { urls, addresses } = await serve(t, (request, response) => {
    const path = new URL(request.url!, "https://any").pathname;
    if (path === "/gzip") response.setHeader("content-encoding", "gzip").end(gzipSync("abc"));
    else if (path === "/br") response.setHeader("content-encoding", "BR").end(brotliCompressSync("abc"));
    else if (path === "/bomb") response.setHeader("content-encoding", "gzip").end(gzipSync(Buffer.alloc(20_000_000)));
    else if (path === "/unknown") response.setHeader("content-encoding", "zstd").end("abc");
    else if (path === "/moved") response.writeHead(302, { location: "http://127.0.0.1/" }).end();
    else if (path === "/upgrade") response.writeHead(101, { connection: "upgrade", upgrade: "websocket" }).end();
    else if (path === "/broken") { response.writeHead(200, { "content-length": "9" }); response.write("abc"); setImmediate(() => response.destroy()); }
    else response.writeHead(404).end();
  });
  const digestSRI = `sha256-${createHash("sha256").update("abc").digest("base64")}`;
  const check = (id: string) => prepareCredential(document({ relatedResource: { id, digestSRI } }), "did:example:issuer");
  await check("https://a.example/gzip");
  await check("https://a.example/br");
  assert.deepEqual(addresses.slice(0, 2), ["203.0.113.7", "2001:db8::7"]);
  for (const [path, reason] of [["bomb", /too large/], ["unknown", /unknown encoding/], ["moved", /returned 302/], ["none", /returned 404/], ["broken", /aborted/], ["upgrade", /gave no usable answer/]] as const) {
    await assert.rejects(check(`https://a.example/${path}`), reason, path);
  }
  const before = urls.length;
  await assert.rejects(check("https://a.example:22/"), /port is not allowed/);
  await assert.rejects(check("https://user:secret@a.example/"), /must not contain a password/);
  assert.equal(urls.length, before);
});

test("fetching can be limited to some origins or turned off", async (t) => {
  resolveTo(t, "203.0.113.7");
  const { urls } = await serve(t, (_request, response) => { response.end("abc"); });
  const digestSRI = `sha256-${createHash("sha256").update("abc").digest("base64")}`;
  const check = (id: string) => prepareCredential(document({ relatedResource: { id, digestSRI } }), "did:example:issuer");
  await check("https://cached.example/");
  setEnv(t, { RWAIX_VC_FETCH_ORIGINS: "https://www.w3.org, https://listed.example:8443" });
  await check("https://listed.example:8443/x");
  // The rule covers resources that are still in the cache.
  for (const id of ["https://cached.example/", "https://listed.example/x", "https://www.w3.org.evil.example/"]) await assert.rejects(check(id), /origin is not allowed/);
  setEnv(t, { RWAIX_VC_FETCH: "0" });
  await assert.rejects(check("https://listed.example:8443/x"), /does not fetch/);
  assert.equal(urls.length, 2);
  // Credentials without related resources do not need the network.
  await issueWithSuite("eddsa-rdfc-2022", document());
  for (const [name, value] of [["RWAIX_VC_FETCH", "off"], ["RWAIX_VC_FETCH_ORIGINS", "http://www.w3.org"], ["RWAIX_VC_FETCH_ORIGINS", "https://www.w3.org/"], ["RWAIX_VC_FETCH_ORIGINS", ","]] as const) {
    setEnv(t, { [name]: value });
    await assert.rejects(startVcApi({ port: 0 }), new RegExp(name));
    setEnv(t, { RWAIX_VC_FETCH: undefined, RWAIX_VC_FETCH_ORIGINS: undefined });
  }
});

test("the media type of a related resource is compared only if that is turned on", async (t) => {
  resolveTo(t, "203.0.113.7");
  await serve(t, (_request, response) => { response.setHeader("content-type", "application/LD+json; charset=utf-8").end("abc"); });
  const digestSRI = `sha256-${createHash("sha256").update("abc").digest("base64")}`;
  const check = (mediaType?: unknown) => prepareCredential(document({ relatedResource: { id: "https://typed.example/", digestSRI, mediaType } }), "did:example:issuer");
  await check("text/html");
  setEnv(t, { RWAIX_VC_CHECK_MEDIA_TYPE: "1" });
  await check("application/ld+json");
  await check();
  for (const mediaType of ["text/html", "application/json", "", 5, null]) await assert.rejects(check(mediaType), /mediaType does not match/);
});

test("the trusted endpoint answers who issued a credential", async (t) => {
  const post = await api(t);
  const [alice, mallory] = [await issuer(t, "a1"), await issuer(t, "b2")];
  const genuine = await issueCredential(alice, document());
  // Anyone can name Alice as the issuer. Only the signature is valid.
  const forged = await issueCredential(mallory, document({ issuer: alice.did }));
  assert.deepEqual((await post("/credentials/verify", { verifiableCredential: forged })).body, { verified: true });

  const good = await post("/trusted/credentials/verify", { verifiableCredential: genuine });
  assert.equal(good.status, 200);
  assert.deepEqual(good.body, { verified: true, issuer: alice.did, issuerTrusted: false });
  const bad = await post("/trusted/credentials/verify", { verifiableCredential: forged });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body, { verified: false, errors: ["Credential issuer must match the verification method controller."] });
  // An issuer can also be an object. A second proof by somebody else does not count.
  await verifyIssuedCredential(await issueCredential(alice, document({ issuer: { id: alice.did, name: "Alice" } })));
  await assert.rejects(verifyIssuedCredential({ ...genuine, proof: [genuine.proof, (await issueCredential(mallory, { ...document(), issuer: alice.did })).proof] }));
  await assert.rejects(verifyIssuedCredential({ ...genuine, credentialSubject: { id: "did:example:other" } }), { status: 400 });
  for (const wrong of [undefined, [genuine], { ...genuine, issuer: [alice.did] }, { ...genuine, issuer: undefined }]) await assert.rejects(verifyIssuedCredential(wrong), { status: 400 });

  // Everyone can sign with the public test keys, so they only count if the operator lists them.
  const tested = await issueWithSuite("eddsa-rdfc-2022", document());
  await assert.rejects(verifyIssuedCredential(tested), /public test key/);
  setEnv(t, { RWAIX_VC_TRUSTED_ISSUERS: `${mallory.did},${tested.issuer}` });
  assert.deepEqual(await verifyIssuedCredential(tested), { issuer: tested.issuer, issuerTrusted: true });
  await assert.rejects(verifyIssuedCredential(genuine), /not on the trust list/);
  await assert.rejects(verifyIssuedCredential(forged), /not on the trust list/);

  for (const options of [{ challenge: "c" }, { domain: "d" }]) {
    assert.equal((await post("/trusted/credentials/verify", { verifiableCredential: tested, options })).status, 400);
  }
});

test("issuing can require a token, and the other endpoints stay open", async (t) => {
  const token = "test-token-with-32-characters-or-more";
  setEnv(t, { RWAIX_VC_ISSUE_TOKEN: token });
  const post = await api(t);
  for (const path of ["/credentials/issue", "/ecdsa/credentials/issue"]) {
    for (const authorization of ["", "Bearer wrong", `Basic ${token}`, `Bearer ${token}x`]) {
      const refused = await post(path, { credential: document() }, authorization === "" ? {} : { authorization });
      assert.equal(refused.status, 401);
      assert.equal(refused.headers.get("www-authenticate"), "Bearer");
      assert.deepEqual(refused.body, { verified: false, errors: ["issuing requires a token"] });
    }
    const issued = await post(path, { credential: document() }, { authorization: `Bearer ${token}` });
    assert.equal(issued.status, 200);
    assert.equal((await post("/credentials/verify", issued.body)).status, 200);
  }
  setEnv(t, { RWAIX_VC_ISSUE_TOKEN: "too-short" });
  await assert.rejects(startVcApi({ port: 0 }), (error: Error) => /at least 32/.test(error.message) && !error.message.includes("too-short"));
});

test("injected keys are not offered to a whole network without a token", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const names = ["RWAIX_VC_EDDSA_SEED_HEX", "RWAIX_VC_ECDSA_KEY_HEX"];
  setEnv(t, { RWAIX_VC_ISSUE_TOKEN: undefined, RWAIX_VC_OPEN_ISSUER: undefined, ...Object.fromEntries(names.map((name) => [name, ""])) });
  assertIssuerGuarded("0.0.0.0");
  for (const name of names) {
    setEnv(t, { [name]: "11".repeat(32) });
    for (const host of ["0.0.0.0", "::", "", "192.168.1.5", "rwaix.example"]) assert.throws(() => assertIssuerGuarded(host), /Refusing to sign with injected keys/, host);
    await assert.rejects(startVcApi({ host: "0.0.0.0", port: 0 }), /RWAIX_VC_ISSUE_TOKEN/);
    for (const host of ["127.0.0.1", "127.8.8.8", "::1", "localhost"]) assertIssuerGuarded(host);
    setEnv(t, { RWAIX_VC_ISSUE_TOKEN: "x".repeat(32) });
    assertIssuerGuarded("0.0.0.0");
    setEnv(t, { RWAIX_VC_ISSUE_TOKEN: undefined, RWAIX_VC_OPEN_ISSUER: "1" });
    assertIssuerGuarded("0.0.0.0");
    setEnv(t, { RWAIX_VC_OPEN_ISSUER: undefined, [name]: "" });
  }
});

test("a credential status is checked against the issuer's own current list", async (t) => {
  const [alice, mallory] = [await issuer(t, "a1"), await issuer(t, "b2")];
  let list: unknown;
  const { urls } = await serve(t, (_request, response) => { response.setHeader("content-type", "application/vc").end(typeof list === "string" ? list : JSON.stringify(list)); });
  const lookup = resolveTo(t, "203.0.113.7");
  const withStatus = (status: unknown) => issueCredential(alice, document({ credentialStatus: status }));
  const credential = await withStatus(entry());
  list = await statusList(alice, encoded(4, 6));
  // The W3C endpoint keeps refusing every credential with a status, without any request.
  await assert.rejects(verifyCredentialDocument(credential), /"checkStatus" function must be given/);
  assert.equal(urls.length, 0);
  await verifyIssuedCredential(credential);
  assert.deepEqual(urls, [LIST]);

  const refused = async (reason: RegExp, given: unknown, status: unknown = undefined) => {
    list = given;
    await assert.rejects(verifyIssuedCredential(status === undefined ? credential : await withStatus(status)), reason);
  };
  const clean = encoded();
  await refused(/is revoked/, await statusList(alice, encoded(5)));
  await refused(/is suspended/, await statusList(alice, encoded(5), {}, { statusPurpose: "suspension" }), entry({ statusPurpose: "suspension" }));
  await refused(/different issuer/, await statusList(mallory, clean));
  await refused(/must match the verification method controller/, await statusList(mallory, clean, { issuer: alice.did }));
  await refused(/different purpose/, await statusList(alice, clean, {}, { statusPurpose: "suspension" }));
  // Whoever serves the list could answer with another one of the same issuer, and write its id under another name.
  const { id: otherId, ...other } = await statusList(alice, clean, { id: "https://status.example/2" });
  for (const swapped of [{ ...other, id: otherId }, { ...other, "@id": otherId }, { ...other, "@context": [V2, { listId: "@id" }], listId: otherId }, await issueCredential(alice, other)]) {
    await refused(/does not have its URL as id/, swapped);
  }
  await refused(/after "validUntil"/, await statusList(alice, clean, { validUntil: "2020-01-01T00:00:00Z" }));
  await refused(/"checkStatus" function|status of its own/, await statusList(alice, clean, { credentialStatus: entry() }));
  await refused(/not a BitstringStatusListCredential/, await issueCredential(alice, document({ id: LIST })));
  await refused(/cannot be decoded/, await statusList(alice, "uAAAA"));
  await refused(/not JSON/, "<html>");
  const signed = await statusList(alice, encoded(5));
  await refused(/Invalid signature/, { ...signed, credentialSubject: { ...signed.credentialSubject as Json, encodedList: clean } });
  const { proof: _proof, ...unsigned } = signed;
  await refused(/No matching proofs|proof/i, unsigned);
  // Another credential of the issuer. Under other names, with the same statements and proof, it looks like a list.
  const terms = (...names: string[]) => ["https://www.w3.org/2018/credentials/v1", Object.fromEntries(names.map((name, index) => [name, `urn:x:${index}`]))];
  const report = await issueCredential(alice, document({
    "@context": terms("Report", "Data", "reason", "text"), id: LIST, type: ["VerifiableCredential", "Report"],
    credentialSubject: { id: "urn:x:s", type: "Data", reason: "revocation", text: clean },
  }));
  await refused(/not a BitstringStatusListCredential/, report);
  await refused(/VC 2.0 context/, {
    ...report, "@context": terms("BitstringStatusListCredential", "BitstringStatusList", "statusPurpose", "encodedList"),
    type: ["VerifiableCredential", "BitstringStatusListCredential"],
    credentialSubject: { id: "urn:x:s", type: "BitstringStatusList", statusPurpose: "revocation", encodedList: clean },
  });

  const good = await statusList(alice, clean);
  await refused(/outside the status list/, good, entry({ statusListIndex: "131072" }));
  for (const statusListIndex of ["-1", "05", "1.5", "0x5"]) await refused(/index is invalid/, good, entry({ statusListIndex }));
  await refused(/type is not supported/, good, { id: "urn:x:1", type: "urn:x:OtherStatus" });
  await refused(/purpose is not supported/, good, entry({ statusPurpose: "message" }));
  await refused(/purpose is not supported/, good, entry({ statusSize: 2 }));
  await refused(/exactly one purpose/, good, entry({ statusListIndex: undefined }));
  await refused(/exactly one purpose/, good, entry({ statusListIndex: ["5", "6"] }));
  await refused(/must be https/, good, entry({ statusListCredential: "http://status.example/1" }));
  await refused(/too many credentialStatus/, good, Array.from({ length: 17 }, (_, index) => entry({ statusListIndex: String(index) })));
  // Every entry counts. A request reads each list once and finishes it before the next, so it never holds several.
  const before = urls.length;
  const elsewhere = entry({ id: "urn:x:2", statusListCredential: "https://status.example/2" });
  for (const index of [5, 9]) {
    await refused(/is revoked/, await statusList(alice, encoded(index)), [entry({ id: "urn:x:1" }), elsewhere, entry({ id: "urn:x:3", statusListIndex: "9" })]);
  }
  assert.equal(urls.length, before + 2);
  lookup.mock.mockImplementation(async () => [{ address: "10.0.0.5", family: 4 }]);
  await refused(/status list host is not public/, good);
});

test("the W3C endpoints check a status only if that is turned on", async (t) => {
  const alice = await issuer(t, "a1");
  resolveTo(t, "203.0.113.7");
  let list = await statusList(alice, encoded());
  await serve(t, (_request, response) => { response.end(JSON.stringify(list)); });
  const plain = await issueCredential(alice, document());
  const credential = await issueCredential(alice, document({ credentialStatus: entry() }));
  const presentation = await present(alice, plain, credential);
  await assert.rejects(verifyCredentialDocument(credential), /"checkStatus" function must be given/);
  await assert.rejects(verifyPresentationDocument(presentation, { challenge: "c" }));
  setEnv(t, { RWAIX_VC_CHECK_STATUS: "1" });
  await verifyCredentialDocument(credential);
  await verifyCredentialDocument(plain);
  await verifyPresentationDocument(presentation, { challenge: "c" });
  list = await statusList(alice, encoded(5));
  await assert.rejects(verifyCredentialDocument(credential), /is revoked/);
  await assert.rejects(verifyPresentationDocument(presentation, { challenge: "c" }), /is revoked/);
  await verifyCredentialDocument(plain);
  await verifyPresentationDocument(await present(alice, plain), { challenge: "c" });
});

test("a holder cannot hide an expiry date or a revocation by renaming signed properties", async (t) => {
  const alice = await issuer(t, "a1");
  resolveTo(t, "203.0.113.7");
  const list = await statusList(alice, encoded(5));
  const { urls } = await serve(t, (_request, response) => { response.end(JSON.stringify(list)); });
  const dateTime = (value: unknown) => ({ type: "http://www.w3.org/2001/XMLSchema#dateTime", "@value": value });
  const hide = (credential: Json, name: string, value = credential[name]) => {
    const { [name]: _hidden, ...rest } = credential;
    return { ...rest, [`${CREDENTIALS}${name}`]: value };
  };
  const expired = await issueCredential(alice, document({ validUntil: "2020-01-01T00:00:00Z" }));
  const early = await issueCredential(alice, document({ validFrom: "2999-01-01T00:00:00Z" }));
  const revoked = await issueCredential(alice, document({ credentialStatus: entry() }));
  const twice = await issueCredential(alice, document({ credentialStatus: [entry({ id: "urn:x:good", statusListIndex: "7" }), entry()] }));
  const [good, bad] = twice.credentialStatus as [Json, Json];
  const disguised: Array<[Json, RegExp]> = [
    [hide(expired, "validUntil", dateTime(expired.validUntil)), /has expired/],
    [hide(early, "validFrom", dateTime(early.validFrom)), /not valid yet/],
    [hide(revoked, "credentialStatus"), /is revoked/],
    // A short name for the same IRI, and the same harmless entry listed twice in place of the bad one.
    [{ ...hide(revoked, "credentialStatus"), "@context": [V2, { x: { "@id": `${CREDENTIALS}credentialStatus`, "@type": "@id" } }], [`${CREDENTIALS}credentialStatus`]: undefined, x: revoked.credentialStatus }, /is revoked/],
    [{ ...hide(twice, "credentialStatus", bad), credentialStatus: [good, good] }, /is revoked/],
  ];
  for (const [credential, reason] of disguised) {
    // The proof is valid, and without the setting the W3C endpoint checks nothing but the proof and the visible dates.
    if (credential.credentialStatus === undefined) await verifyCredentialDocument(credential);
    await assert.rejects(verifyIssuedCredential(credential), reason);
    const presentation = await present(alice, credential);
    setEnv(t, { RWAIX_VC_CHECK_STATUS: "1" });
    await assert.rejects(verifyCredentialDocument(credential), reason);
    await assert.rejects(verifyPresentationDocument(presentation, { challenge: "c" }), reason);
    setEnv(t, { RWAIX_VC_CHECK_STATUS: undefined });
  }
  assert.ok(urls.length > 0);
});

test("many status entries are refused before they cost time", () => {
  const statements = (count: number, name: string) => Array.from({ length: count }, (_, index) => `<urn:x:${"a".repeat(2_000)}> <${name}> <urn:x:${index}> .\n`).join("");
  const start = performance.now();
  assert.throws(() => judgeStatements([statements(4_900, `${CREDENTIALS}credentialStatus`)]), /too many credentialStatus entries/);
  assert.equal(judgeStatements([statements(16, `${CREDENTIALS}credentialStatus`) + statements(4_900, "urn:x:p")]).length, 1);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 2_000, `took ${Math.round(elapsed)} ms`);
});

test("a signed statement is read correctly, however long and unusual its text is", () => {
  const judge = (object: string, predicate = `${CREDENTIALS}validUntil`) => judgeStatements([`<urn:x:s> <${predicate}> ${object} .\n`]);
  const past = "\"2020-01-01T00:00:00Z\"";
  for (const object of ["\"someday\"", past, `${past}@en`, `${past}^^<http://www.w3.org/2001/XMLSchema#dateTime>`, `${past}^^<urn:x:"> <urn:x:g>`, `${past} _:c14n0`]) {
    assert.throws(() => judge(object), /has expired/);
  }
  // Text that looks like the end of a statement, and as many escapes as a request can hold.
  for (const text of ["\\\" .", "\\\\", `\\"^^<urn:x:t> <urn:x:g> .`, "", "\\u007F".repeat(1_900_000)]) {
    for (const end of ["", "@en", "^^<urn:x:t>", " <urn:x:g>"]) assert.deepEqual(judge(`"${text}"${end}`, "urn:x:p"), []);
  }
  for (const object of ["\"x", "\"x\\\"", "<urn:x:a>b>", "<urn:x:a", "x", "", `${past} <urn:x:g> x`]) assert.throws(() => judge(object, "urn:x:p"), /cannot be read/);
});

test("a small request cannot grow into gigabytes of statements", { timeout: 20_000 }, async (t) => {
  const issue = (credentialSubject: unknown, context: Json = {}) => issueWithSuite("eddsa-rdfc-2022", document({ "@context": [V2, context], credentialSubject }));
  const values = (count: number) => Array.from({ length: count }, (_, index) => String(index));
  const long = "a".repeat(100_000);
  // Every statement about a node repeats its id, so 0.1 MB would become 450 MB. The same goes for IRIs from a context.
  await assert.rejects(issue({ id: `urn:x:${long}`, "urn:x:p": values(4_500) }), /statements .* too long/);
  // Reading such an id once for each statement would take seconds as well, so the refusal comes before that.
  const start = performance.now();
  await assert.rejects(issue({ id: `urn:x:${"a".repeat(1_900_000)}`, "urn:x:p": values(4_500) }), /statements .* too long/);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1_500, `took ${Math.round(elapsed)} ms`);
  await assert.rejects(issue({ id: "urn:x:s", p: values(4_500) }, { p: `urn:x:${long}` }), /too large for its contexts/);
  // All documents in a request share one budget. A presentation repeats the statements of its credentials.
  const holder = await issuer(t, "a1");
  const part = await issue({ id: `urn:x:${long}`, "urn:x:p": values(90) });
  await verifyPresentationDocument(await present(holder, part), { challenge: "c" });
  const both = await present(holder, part, part);
  await assert.rejects(verifyPresentationDocument(both, { challenge: "c" }), { status: 400 });
  // A long value appears once, so it is no problem.
  const image = { id: `data:image/png;base64,${"A".repeat(1_500_000)}`, "urn:x:caption": "logo" };
  await verifyCredentialDocument(await issue({ id: "urn:x:s", "urn:x:image": image, "urn:x:text": "b".repeat(300_000), "urn:x:p": values(1_000) }));
});

test("no request changes how later ones are read", async (t) => {
  const clean = () => { for (const name of Object.keys(Object.prototype)) delete (Object.prototype as Json)[name]; };
  const issue = (contexts: unknown[], subject: Json = {}) =>
    issueWithSuite("eddsa-rdfc-2022", document({ "@context": [V2, ...contexts], credentialSubject: { id: "did:example:s", ...subject } }));
  const check = async (signed: Json) => {
    await verifyCredentialDocument(signed);
    await assert.rejects(verifyCredentialDocument({ ...signed, credentialSubject: { id: "did:example:s", role: "administrator" } }), { status: 400 });
  };

  await t.test("through a prototype, which the JSON text of a context does not show", async () => {
    // jsonld keeps contexts under their JSON text. This one would stand for the genuine one, in which the role is signed.
    const hidden = JSON.parse(`{"role":"urn:x:role","__proto__":{"@context":{"role":"@index"}}}`) as Json;
    await assert.rejects(issue([hidden], { role: "user" }), /__proto__/);
    await check(await issue([{ role: "urn:x:role" }], { role: "user" }));
    await assert.rejects(verifyCredentialDocument(JSON.parse(`{"proof":{"deep":[{"__proto__":1}]}}`)), /__proto__/);
  });

  await t.test("through an import, which jsonld keeps in place of the published context", async () => {
    const published = "https://w3id.org/security/data-integrity/v2";
    await issue([{ "@import": published, role: "urn:x:role" }], { role: "user" });
    await verifyCredentialDocument(await issue([published]));
    await check(await issue([{ "@import": published, role: "urn:x:other" }], { role: "user" }));
  });

  // jsonld uses ids as keys of ordinary objects, and finds out only later that an id is relative.
  for (const id of ["./__proto__", "./constructor"]) {
    for (const [name, definition, link] of [
      ["a reference", { "@type": "@id" }, id],
      ["the key of a node", { "@container": "@id" }, { [id]: { "urn:x:p": "1" } }],
      ["the key of a graph", { "@container": ["@graph", "@id"] }, { [id]: { id: "urn:x:node", "urn:x:p": "1" } }],
    ] as const) {
      await t.test(`through the id ${id} as ${name}`, async (t) => {
        t.after(clean);
        await assert.rejects(issue([{ "@base": "x", link: { "@id": "urn:x:link", ...definition } }], { link }), { status: 400 });
        assert.deepEqual([Object.keys(Object.prototype), Object.keys(Object)], [[], []]);
        await check(await issue([{ role: "urn:x:role" }], { role: "user" }));
      });
    }
  }
});

test("contexts cannot grow a request into gigabytes", { timeout: 60_000 }, async () => {
  const issue = (context: Json, subject: unknown) => issueWithSuite("eddsa-rdfc-2022", document({ "@context": [V2, context], credentialSubject: subject }));
  const names = (count: number, value: (index: number) => unknown) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`t${index}`, value(index)]));
  const nested = (levels: number, wrap: (inner: unknown) => unknown, inner: unknown) => Array.from({ length: levels }).reduce(wrap, inner);
  const long = "v".repeat(1_500);
  const shapes: Array<[name: string, expected: RegExp, run: () => Promise<unknown>]> = [
    ["a long term", /IRI that is too long/, () => issue({ p: `urn:x:${"p".repeat(2_000)}` }, { id: "urn:x:s", p: "1" })],
    ["a long name", /name is too long/, () => issue({}, { id: "urn:x:s", [`urn:x:${"n".repeat(1_900_000)}`]: Array.from({ length: 4_500 }, () => 1) })],
    ["a long language", /name is too long/, () => issue({ text: { "@id": "urn:x:text", "@container": "@language" } }, { id: "urn:x:s", text: { ["A-".repeat(900_000)]: Array.from({ length: 4_500 }, () => "x") } })],
    ["a long prefix", /too large for its contexts/, () => issue({ ex: `urn:x:${"p".repeat(1_800_000)}:`, ...names(900, (index) => `ex:${index}`) }, { id: "urn:x:s" })],
    ["long names in a context", /too large for its contexts/, () => issue({ p: { "@id": "urn:x:p", "@context": Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`${index}`.padEnd(9_000, "n"), "urn:x:n"])) } }, { id: "urn:x:s", p: Array.from({ length: 400 }, () => ({ "urn:x:q": 1 })) })],
    // A few kilobytes are enough here, because each level of nesting makes the IRIs longer.
    ["a relative vocabulary", /IRI that is too long/, () => issue({ "@vocab": "urn:v:", p: { "@id": "urn:x:p", "@context": { "@vocab": long } } }, nested(95, (inner) => ({ p: inner }), names(250, () => 1)))],
    ["a relative base", /IRI that is too long/, () => issue({ "@base": "https://a.example/", p: { "@id": "urn:x:p", "@context": { "@base": `${long}/` } } }, nested(95, (inner) => ({ p: inner }), { id: "x", "urn:x:q": 1 }))],
    ["prefixes in turn", /IRI that is too long/, () => issue(
      { a: "urn:a:", b: "urn:b:", p: { "@id": "urn:x:p", "@context": { a: `b:${long}:` } }, q: { "@id": "urn:x:q", "@context": { b: `a:${long}:` } } },
      nested(47, (inner) => ({ p: { q: inner } }), names(3_000, () => 1)),
    )],
  ];
  for (const [name, expected, run] of shapes) {
    const start = performance.now();
    await assert.rejects(run(), expected, name);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 1_500, `${name} took ${Math.round(elapsed)} ms`);
  }
});

test("a proof chain counts for the limits of contexts, because each proof covers a version of its own", async () => {
  const { proof, ...signed } = await issueWithSuite("eddsa-rdfc-2022", document()) as { proof: Json };
  const terms = (count: number, length: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`t${index}_`.padEnd(length, "t"), "urn:x:t"]));
  for (const [context, values] of [[terms(500, 5), 300], [terms(10, 9_900), 600]] as const) {
    const check = (previous: Json) => verifyCredentialDocument({
      ...signed, "@context": [V2, context], "urn:x:p": Array.from({ length: values }, () => 1), proof: [{ ...proof, id: "urn:x:1" }, { ...proof, id: "urn:x:2", ...previous }],
    });
    await assert.rejects(check({}), /Verification error/);
    await assert.rejects(check({ previousProof: "urn:x:1" }), /too large for its contexts/);
  }
});

test("a context is processed once for each document, however often it is used", async () => {
  const activeCtx = { mappings: new Map() };
  const find = async (contexts: DocumentContexts) => (await contexts.resolve({ activeCtx, context: { role: "urn:x:role" } }))[0]!;
  const one = new DocumentContexts();
  const processed = { context: { mappings: new Map([["role", { "@id": "urn:x:role" }]]) } };
  (await find(one)).setProcessed(activeCtx, processed);
  assert.equal((await find(one)).getProcessed(activeCtx), processed);
  assert.equal((await find(new DocumentContexts())).getProcessed(activeCtx), undefined);
});

test("contexts that a request brings keep their meaning", async () => {
  const context = {
    "@base": "https://a.example/people/", "@vocab": "https://a.example/terms#", ex: "https://b.example/",
    role: "ex:role", knows: { "@type": "@id" }, label: { "@container": "@language" },
    part: { "@id": "ex:part", "@context": { "@vocab": "https://c.example/#", role: "ex:partRole" } },
    Office: { "@id": "ex:Office", "@context": { floor: "ex:floor" } },
  };
  const credential = document({
    "@context": [V2, context], issuer: "did:example:i",
    credentialSubject: { id: "https://a.example/people/bob", role: "user", knows: "../carol", label: { de: "Leiter" }, part: { role: "x", size: "1" }, other: { type: "Office", floor: "2" } },
  });
  const canonize = (input: object) => (eddsaRdfc2022.canonize as (input: object, options: object) => Promise<string>)(input, { documentLoader, base: null, safe: true });
  const statements = await canonize(credential);
  for (const expected of [
    `<https://a.example/people/bob> <https://b.example/role> "user"`, `<https://a.example/people/bob> <https://a.example/terms#knows> <https://a.example/carol>`,
    `<https://a.example/terms#label> "Leiter"@de`, `<https://b.example/partRole> "x"`, `<https://c.example/#size> "1"`, `<https://b.example/floor> "2"`,
  ]) assert.ok(statements.includes(expected), expected);
  // The signature covers exactly what the library makes of the credential.
  const { proof, ...unsigned } = await issueWithSuite("eddsa-rdfc-2022", credential) as { proof: { proofValue: string } };
  const { proofValue, ...options } = proof;
  const digest = async (input: object) => createHash("sha256").update(await canonize(input)).digest();
  const data = Buffer.concat([await digest({ "@context": credential["@context"], ...options }), await digest(unsigned)]);
  assert.equal(proofValue, `z${base58btc(await (await loadIssuers()).eddsa.signer.sign({ data }))}`);
  await verifyCredentialDocument({ ...unsigned, proof });
  // A name without a meaning would not be signed, so nothing is signed.
  await assert.rejects(issueWithSuite("eddsa-rdfc-2022", document({ credentialSubject: { id: "did:example:s", role: "user" } })), /Safe mode validation error/);
});

test("the trusted endpoint accepts only names whose meaning is known", async (t) => {
  const post = await api(t);
  const alice = await issuer(t, "a1");
  const check = async (verifiableCredential: unknown, knownContext?: unknown) => {
    const { body } = await post("/trusted/credentials/verify", { verifiableCredential, options: { knownContext } });
    return body.verified === true ? "verified" : (body.errors as string[])[0]!;
  };
  const bob = { id: "did:example:bob", name: "root" };
  const signed = await issueCredential(alice, document({ credentialSubject: bob }));
  assert.equal(await check(signed), "verified");
  // Each of these shows a role that Alice has not signed, and yet her proof verifies.
  for (const shown of [
    { ...signed, "@context": [V2, { role: "https://schema.org/name" }], credentialSubject: { id: bob.id, role: "root" } },
    { ...signed, "@context": [V2, { role: "@index" }], credentialSubject: { ...bob, role: "administrator" } },
    { ...signed, credentialSubject: { "@context": { role: "@index" }, ...bob, role: "administrator" } },
  ]) {
    await verifyCredentialDocument(shown);
    assert.match(await check(shown), /defines names of its own/);
  }
  await verifyCredentialDocument({ ...signed, id: "_:administrator" });
  assert.match(await check({ ...signed, id: "_:administrator" }), /blank node/);

  // An issuer can have terms of its own, if the caller says which.
  const context = [V2, { role: "https://issuer.example/role" }];
  const own = await issueCredential(alice, document({ "@context": context, credentialSubject: { id: bob.id, role: "user" } }));
  assert.match(await check(own), /defines names of its own.*knownContext/);
  assert.equal(await check(own, context), "verified");
  for (const unknown of [[V2], [V2, { role: "https://issuer.example/other" }], V2, null, 5]) assert.match(await check(own, unknown), /differs from options.knownContext/);
  assert.equal(await check(signed, V2), "verified");
  assert.match(await check(signed, context), /differs from options.knownContext/);
  // The published contexts of an embedded credential are fine.
  assert.equal(await check(await issueCredential(alice, document({ "@context": [V2, "https://www.w3.org/ns/credentials/examples/v2"], credentialSubject: { id: bob.id, holds: signed } }))), "verified");
});

test("an expired proof does not count on the trusted endpoint", async (t) => {
  const alice = await issuer(t, "a1");
  const sign = async (expires: string) => {
    const credential = document({ issuer: alice.did });
    const suite = new DataIntegrityProof({ signer: alice.signer, cryptosuite: eddsaRdfc2022 });
    suite.proof = { "@context": credential["@context"], expires };
    const { "@context": _context, ...proof } = await suite.createProof({ document: credential, purpose: new jsigs.purposes.AssertionProofPurpose(), documentLoader });
    return { ...credential, proof };
  };
  await verifyIssuedCredential(await sign("2999-01-01T00:00:00Z"));
  await assert.rejects(verifyIssuedCredential(await sign("2020-01-01T00:00:00Z")), /has expired/);
});

test("a program ends after its last job in the thread, and not before", { timeout: 60_000 }, async () => {
  const script = `
    const { issueWithSuite } = await import("./packages/vc-api/src/index.ts");
    const credential = { "@context": ["${V2}"], type: ["VerifiableCredential"], credentialSubject: { id: "did:example:s" } };
    for (let i = 0; i < 2; i++) console.log(Object.keys(await issueWithSuite("eddsa-rdfc-2022", credential)).at(-1));`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)), env: { ...process.env, RWAIX_VC_WORKER_TIMEOUT_MS: "30000" }, stdio: ["ignore", "pipe", "inherit"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  const [code] = await once(child, "close");
  assert.deepEqual([code, output], [0, "proof\nproof\n"]);
});

test("requests can be limited per client", async (t) => {
  assert.equal(secondsToWait("a", 2, 0), 0);
  assert.equal(secondsToWait("a", 2, 0), 0);
  assert.equal(secondsToWait("a", 2, 0), 30);
  assert.equal(secondsToWait("b", 2, 0), 0, "each client has its own allowance");
  assert.equal(secondsToWait("a", 2, 29_000), 1);
  assert.equal(secondsToWait("a", 2, 30_000), 0);
  assert.equal(secondsToWait("a", 2, 30_000), 30);
  assert.equal(secondsToWait("a", 2, 10_000_000), 0);
  assert.equal(secondsToWait("a", 2, 10_000_000), 0);
  assert.equal(secondsToWait("a", 2, 10_000_000), 30, "an idle client saves up one minute, not more");

  const from = (remoteAddress: string, headers = {}) => ({ socket: { remoteAddress }, headers }) as unknown as IncomingMessage;
  assert.equal(clientOf(from("10.0.0.1", { "x-real-ip": "203.0.113.9" }), undefined), "10.0.0.1", "callers cannot choose their address");
  assert.equal(clientOf(from("10.0.0.1", { "x-real-ip": "203.0.113.9" }), "x-real-ip"), "203.0.113.9");
  for (const header of [undefined, "", "unknown", "1.2.3.4, 5.6.7.8"]) assert.equal(clientOf(from("10.0.0.1", { "x-real-ip": header }), "x-real-ip"), "10.0.0.1");
  assert.equal(clientOf(from("::ffff:203.0.113.9"), undefined), "203.0.113.9");
  assert.equal(clientOf(from("2001:db8:1:2:3:4:5:6"), undefined), "2001:db8:1:2::/64");
  assert.equal(clientOf(from("2001:0db8:1:2::1%eth0"), undefined), "2001:db8:1:2::/64");
  assert.equal(clientOf(from("2001:db8::9"), undefined), "2001:db8:0:0::/64");
  assert.equal(clientOf(from("::1"), undefined), "0:0:0:0::/64");

  const post = await api(t);
  setEnv(t, { RWAIX_VC_REQUESTS_PER_MINUTE: "3", RWAIX_VC_CLIENT_ADDRESS_HEADER: "X-Real-IP" });
  const as = (address: string) => post("/credentials/issue", { credential: document() }, { "x-real-ip": address });
  for (let i = 0; i < 3; i++) assert.equal((await as("198.51.100.1")).status, 200);
  const refused = await as("198.51.100.1");
  assert.equal(refused.status, 429);
  assert.deepEqual(refused.body, { verified: false, errors: ["too many requests"] });
  assert.match(refused.headers.get("retry-after") ?? "", /^(19|20)$/);
  assert.equal((await as("198.51.100.2")).status, 200);
  // Off by default: a W3C suite run sends 222 requests in quick succession.
  setEnv(t, { RWAIX_VC_REQUESTS_PER_MINUTE: undefined });
  for (let i = 0; i < 250; i++) assert.equal((await post("/credentials/verify", {})).status, 400);
});

test("JSON-LD work can run in a thread that is ended when it takes too long", { timeout: 60_000 }, async (t) => {
  const post = await api(t);
  const heavy = document({ credentialSubject: Array.from({ length: 2_000 }, (_, index) => ({ id: `did:example:${index}` })) });
  const inProcess = await Promise.all([document(), document({ validFrom: "x" }), document({ credentialSubject: {} })].map((credential) => post("/credentials/issue", { credential })));
  setEnv(t, { RWAIX_VC_WORKER_TIMEOUT_MS: "30000" });
  const isolated = await Promise.all([document(), document({ validFrom: "x" }), document({ credentialSubject: {} })].map((credential) => post("/credentials/issue", { credential })));
  assert.deepEqual(isolated.map(({ status }) => status), [200, 400, 400]);
  assert.deepEqual(isolated.slice(1).map(({ body }) => body), inProcess.slice(1).map(({ body }) => body), "the same errors as without a thread");
  const issued = isolated[0]!.body;
  assert.deepEqual((await post("/credentials/verify", issued)).body, { verified: true });
  const { verifiableCredential } = issued as { verifiableCredential: Json };
  const tampered = { ...verifiableCredential, credentialSubject: { id: "did:example:other" } };
  assert.equal((await post("/credentials/verify", { verifiableCredential: tampered })).status, 400);

  // The server keeps answering while the thread works on a large document.
  const order: string[] = [];
  const slow = post("/credentials/issue", { credential: heavy }).then((answer) => { order.push("slow"); return answer; });
  for (let i = 0; i < 5; i++) { await post("/credentials/issue", { credential: null }); order.push("quick"); }
  assert.equal((await slow).status, 200);
  assert.deepEqual(order, [...Array<string>(5).fill("quick"), "slow"]);

  setEnv(t, { RWAIX_VC_WORKER_TIMEOUT_MS: "1" });
  const terminate = t.mock.method(Worker.prototype, "terminate");
  const late = await post("/credentials/issue", { credential: heavy });
  assert.equal(late.status, 503);
  assert.deepEqual(late.body, { verified: false, errors: ["processing took too long"] });
  assert.equal(terminate.mock.callCount(), 1);

  // A thread that cannot start leaves a reason in the log, not in the answer.
  const log = t.mock.method(console, "error", () => undefined);
  setEnv(t, { RWAIX_VC_WORKER_TIMEOUT_MS: "30000", TSX_TSCONFIG_PATH: "/missing/tsconfig.json" });
  const broken = await post("/credentials/issue", { credential: document() });
  assert.deepEqual([broken.status, broken.body.errors], [503, ["processing failed"]]);
  assert.match(String(log.mock.calls[0]?.arguments[0]), /thread.*missing\/tsconfig\.json/);
  setEnv(t, { TSX_TSCONFIG_PATH: undefined });
  assert.equal((await post("/credentials/issue", { credential: document() })).status, 200, "a new thread takes over");
  // At most 64 requests wait for the thread. More would only time out later.
  const crowd = await Promise.allSettled(Array.from({ length: 70 }, () => issueWithSuite("eddsa-rdfc-2022", document())));
  assert.equal(crowd.filter(({ status }) => status === "fulfilled").length, 64);
  for (const answer of crowd) if (answer.status === "rejected") assert.match(String(answer.reason), /server is busy/);
});
