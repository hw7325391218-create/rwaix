import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { test } from "node:test";
import { DataIntegrityProof } from "@digitalbazaar/data-integrity";
import { cryptosuite as ecdsaRdfc2019 } from "@digitalbazaar/ecdsa-rdfc-2019-cryptosuite";
import { cryptosuite as eddsaRdfc2022 } from "@digitalbazaar/eddsa-rdfc-2022-cryptosuite";
import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/p256.js";
import jsigs from "jsonld-signatures";
import { issueWithSuite, loadIssuers, startVcApi, verifyCredentialDocument, verifyPresentationDocument } from "../src/index.js";
import { documentLoader } from "../src/loader.js";
import { prepareCredential } from "../src/validate.js";
import { resolveTo, serve } from "./support.js";

const unsigned = {
  "@context": ["https://www.w3.org/ns/credentials/v2"],
  type: ["VerifiableCredential"],
  credentialSubject: { id: "did:example:subject" },
};

const SUITES = ["eddsa-rdfc-2022", "ecdsa-rdfc-2019"] as const;
const range = <T>(count: number, make: (index: number) => T): T[] => Array.from({ length: count }, (_, index) => make(index));
const credential = (subject: unknown, contexts: unknown[] = []) => ({
  "@context": ["https://www.w3.org/ns/credentials/v2", ...contexts],
  type: ["VerifiableCredential"],
  issuer: "did:example:issuer",
  credentialSubject: subject,
});

/** Signs with the plain library, following section 4.3 of VC Data Integrity. A chained proof covers earlier ones. */
async function signProof(document: ReturnType<typeof credential>, proof: Record<string, unknown>, covered: unknown[] = []) {
  const library = eddsaRdfc2022.canonize as (input: object, options: object) => Promise<string>;
  const canonize = (input: object, options: object) => library(input, { ...options, maxWorkFactor: Infinity });
  const suite = new DataIntegrityProof({ signer: (await loadIssuers()).eddsa.signer, cryptosuite: { ...eddsaRdfc2022, canonize } });
  suite.proof = { "@context": document["@context"], ...proof };
  const { "@context": _context, ...created } = await suite.createProof({
    document: covered.length > 0 ? { ...document, proof: covered } : document,
    purpose: new jsigs.purposes.AssertionProofPurpose(), documentLoader,
  });
  return created;
}

test("eddsa and ecdsa did:key issuers round-trip a VC DM 2 credential", async () => {
  const eddsa = await issueWithSuite("eddsa-rdfc-2022", unsigned);
  const proof = eddsa.proof as { type: string; cryptosuite: string; proofValue: string; verificationMethod: string };
  assert.equal(proof.type, "DataIntegrityProof");
  assert.equal(proof.cryptosuite, "eddsa-rdfc-2022");
  assert.equal(proof.proofValue.startsWith("z"), true);
  assert.match(proof.verificationMethod, /^did:key:z6Mk.+#z6Mk/);
  await verifyCredentialDocument(eddsa);

  const ecdsa = await issueWithSuite("ecdsa-rdfc-2019", structuredClone(unsigned));
  const ecdsaProof = ecdsa.proof as { cryptosuite: string; verificationMethod: string; proofValue: string };
  assert.equal(ecdsaProof.cryptosuite, "ecdsa-rdfc-2019");
  assert.equal(ecdsaProof.proofValue.startsWith("z"), true);
  assert.match(ecdsaProof.verificationMethod, /^did:key:zDna.+#zDna/);
  await verifyCredentialDocument(ecdsa);
});

test("the issuer rejects an empty credential subject", async () => {
  await assert.rejects(() => issueWithSuite("eddsa-rdfc-2022", {
    "@context": ["https://www.w3.org/ns/credentials/v2"],
    type: ["VerifiableCredential"],
    credentialSubject: {},
  }));
});

test("POST /vc-api/credentials/issue and /credentials/verify", async () => {
  const started = await startVcApi({ host: "127.0.0.1", port: 0 });
  const base = `http://${started.host}:${started.port}`;
  try {
    const issued = await fetch(`${base}/vc-api/credentials/issue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential: unsigned }),
    });
    assert.equal(issued.status, 200);
    assert.equal(issued.headers.get("x-content-type-options"), "nosniff");
    assert.equal(issued.headers.get("cache-control"), "no-store");
    const body = await issued.json() as { verifiableCredential: unknown };
    const verified = await fetch(`${base}/credentials/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ verifiableCredential: body.verifiableCredential, options: { checks: ["proof"] } }),
    });
    assert.equal(verified.status, 200);
    assert.deepEqual(await verified.json(), { verified: true });
    const tampered = structuredClone(body.verifiableCredential) as { credentialSubject: { id: string } };
    tampered.credentialSubject.id = "did:example:other";
    const rejected = await fetch(`${base}/vc-api/credentials/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ verifiableCredential: tampered }),
    });
    assert.equal(rejected.status, 400);
    const failure = await rejected.json() as { verified: boolean; errors: string[] };
    assert.equal(failure.verified, false);
    assert.equal(failure.errors.length, 1);
  } finally {
    started.server.close();
  }
});

test("prefixed ECDSA issuance and verification keep the VC-API response shapes", async (t) => {
  const started = await startVcApi({ port: 0 });
  t.after(() => { started.server.close(); });
  const base = `http://${started.host}:${started.port}/vc-api`;
  const issued = await fetch(`${base}/ecdsa/credentials/issue`, {
    method: "POST", body: JSON.stringify({ credential: unsigned }),
  });
  assert.equal(issued.status, 200);
  const body = await issued.json() as { verifiableCredential: { proof: { cryptosuite: string } } };
  assert.deepEqual(Object.keys(body), ["verifiableCredential"]);
  assert.equal(body.verifiableCredential.proof.cryptosuite, "ecdsa-rdfc-2019");
  const verified = await fetch(`${base}/credentials/verify`, { method: "POST", body: JSON.stringify(body) });
  assert.equal(verified.status, 200);
  assert.deepEqual(await verified.json(), { verified: true });
});

test("malformed and oversized VC requests return bounded errors and leave the server usable", async (t) => {
  const started = await startVcApi({ port: 0 });
  t.after(() => { started.server.close(); });
  const url = `http://${started.host}:${started.port}/vc-api/credentials/issue`;
  const invalid = await fetch(url, { method: "POST", body: "{invalid-input" });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { verified: false, errors: ["invalid JSON"] });
  const limit = 2 * 1024 * 1024;
  const boundary = await fetch(url, { method: "POST", body: "{}".padEnd(limit) });
  assert.equal(boundary.status, 400);
  await boundary.text();
  const large = await new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
    let settled = false;
    const req = request(url, { method: "POST", headers: { "content-length": String(limit + 1) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        settled = true;
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      });
    });
    req.on("error", (err) => { if (!settled) reject(err); });
    req.flushHeaders();
  });
  assert.equal(large.status, 413);
  assert.deepEqual(large.body, { verified: false, errors: ["request body is too large"] });
  const chunked = await new Promise<number | undefined>((resolve, reject) => {
    let gotResponse = false;
    const req = request(url, { method: "POST" }, (res) => {
      gotResponse = true;
      res.resume();
      res.once("end", () => resolve(res.statusCode));
    });
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (!gotResponse && err.code !== "EPIPE" && err.code !== "ECONNRESET") reject(err);
    });
    req.write("é".repeat(limit / 2));
    req.end("x");
  });
  assert.equal(chunked, 413);
  const valid = await fetch(url, { method: "POST", body: JSON.stringify({ credential: unsigned }) });
  assert.equal(valid.status, 200);
  await valid.text();
});

test("relatedResource hashes streamed data once and checks both digest formats on cache hits", async (t) => {
  const id = "https://resource.example/content";
  const digestSRI = `sha384-${createHash("sha384").update("abc").digest("base64")}`;
  const digestMultibase = `u${createHash("sha256").update("abc").digest("base64url")}`;
  resolveTo(t, "203.0.113.7");
  const { urls } = await serve(t, (_request, response) => { response.write("a"); response.end("bc"); });
  const check = (sri: string, multi: string) => prepareCredential({
    ...unsigned, relatedResource: { id, digestSRI: sri, digestMultibase: multi },
  }, "did:example:issuer");
  await check(digestSRI, digestMultibase);
  await assert.rejects(check("wrong", digestMultibase), /digestSRI does not match/);
  await assert.rejects(check(digestSRI, "wrong"), /digestMultibase does not match/);
  assert.equal(urls.length, 1);
  for (let i = 0; i < 64; i++) {
    await prepareCredential({ ...unsigned, relatedResource: { id: `${id}/${i}`, digestSRI } }, "did:example:issuer");
  }
  await check(digestSRI, digestMultibase);
  assert.equal(urls.length, 66, "oldest entry was evicted");
});

test("relatedResource cancels oversized streams and bounds per-credential requests", async (t) => {
  resolveTo(t, "203.0.113.7");
  let closed: () => void;
  const cancelled = new Promise<void>((resolve) => { closed = resolve; });
  const { urls } = await serve(t, (_request, response) => {
    const send = () => { while (response.write(Buffer.alloc(250_001))) { /* The body never ends. */ } };
    response.on("drain", send).on("close", () => closed());
    send();
  });
  const resource = { id: "https://resource.example/large", digestSRI: "wrong" };
  const check = (relatedResource: unknown) => prepareCredential({ ...unsigned, relatedResource }, "did:example:issuer");
  await assert.rejects(check(Array(17).fill(resource)), /too many related resources/);
  await assert.rejects(check({ ...resource, id: "http://resource.example/" }), /must be https/);
  await assert.rejects(check(resource), /too large/);
  await cancelled;
  assert.equal(urls.length, 1);
});

test("both suites sign the RDFC-1.0 canonical form, including escaped control characters", async () => {
  for (const suite of SUITES) {
    const issued = await issueWithSuite(suite, credential({ id: "did:example:s", "urn:x:note": "tab\there\u0001" }));
    const proof = issued.proof as { created: string; proofValue: string; verificationMethod: string };
    // Written by hand from the RDFC-1.0 and N-Quads rules, so the library is not checked against itself.
    const documentQuads = [
      '<did:example:s> <urn:x:note> "tab\\there\\u0001" .',
      "_:c14n0 <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://www.w3.org/2018/credentials#VerifiableCredential> .",
      "_:c14n0 <https://www.w3.org/2018/credentials#credentialSubject> <did:example:s> .",
      "_:c14n0 <https://www.w3.org/2018/credentials#issuer> <did:example:issuer> .",
    ];
    const proofQuads = [
      `_:c14n0 <http://purl.org/dc/terms/created> "${proof.created}"^^<http://www.w3.org/2001/XMLSchema#dateTime> .`,
      "_:c14n0 <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://w3id.org/security#DataIntegrityProof> .",
      `_:c14n0 <https://w3id.org/security#cryptosuite> "${suite}"^^<https://w3id.org/security#cryptosuiteString> .`,
      "_:c14n0 <https://w3id.org/security#proofPurpose> <https://w3id.org/security#assertionMethod> .",
      `_:c14n0 <https://w3id.org/security#verificationMethod> <${proof.verificationMethod}> .`,
    ];
    const hash = (quads: string[]) => createHash("sha256").update(`${quads.join("\n")}\n`).digest();
    const signed = Buffer.concat([hash(proofQuads), hash(documentQuads)]);
    const signature = base58(proof.proofValue.slice(1));
    const key = base58(proof.verificationMethod.split("#z")[1]!).subarray(2);
    assert.ok(suite === "eddsa-rdfc-2022"
      ? ed25519.verify(signature, signed, key)
      : p256.verify(signature, createHash("sha256").update(signed).digest(), key), suite);
  }
});

function base58(text: string): Uint8Array {
  let value = 0n;
  for (const char of text) value = value * 58n + BigInt("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".indexOf(char));
  const hex = value === 0n ? "" : value.toString(16);
  // Every leading "1" stands for a zero byte. About one signature in 128 starts with one.
  const zeros = text.length - text.replace(/^1+/, "").length;
  return Uint8Array.from([...Buffer.alloc(zeros), ...Buffer.from(hex.padStart(hex.length + (hex.length % 2), "0"), "hex")]);
}

test("the base58 helper of these tests keeps leading zero bytes", () => {
  assert.deepEqual(base58("1112"), Uint8Array.from([0, 0, 0, 1]));
  assert.deepEqual(base58("11"), Uint8Array.from([0, 0]));
  assert.deepEqual(base58("5Q"), Uint8Array.from([255]));
});

const IDS = { "@type": "@id" };
/** Blank nodes that all link to one another. */
const linked = (count: number) => range(count, (i) => ({ id: `_:n${i}`, "urn:x:p": range(count, (j) => ({ id: `_:n${j}` })).filter((_, j) => j !== i) }));
const LOOK_THE_SAME = { status: 400, message: "document has too many blank nodes that look the same" };

test("graphs that are expensive to canonicalize are refused quickly on issue and verify", { timeout: 20_000 }, async () => {
  // Nine mutually linked blank nodes ran for more than 45 seconds before canonicalization had a budget.
  const poison = credential({ id: "did:example:s", "urn:x:q": linked(9) });
  const ring = credential({ id: "did:example:s", "urn:x:q": range(1_200, (i) => ({ id: `_:n${i}`, "urn:x:p": { id: `_:n${(i + 1) % 1_200}` } })) });
  // Both hubs link to 14 nodes that a ring has already labelled. All 14! orders give the same result.
  const orders = range(8, (name) => credential({ id: "did:example:s", "urn:x:q": [
    ...range(2, (i) => ({ id: `_:hub${i}`, first: "_:start", all: range(14, (j) => `_:n${j}`) })),
    { id: "_:start", next: "_:n0" },
    ...range(14, (i) => ({ id: `_:n${i}`, next: i < 13 ? `_:n${i + 1}` : "_:start" })),
  ] }, [{ all: { "@id": "urn:x:all", ...IDS }, next: { "@id": "urn:x:next", ...IDS }, first: { "@id": `urn:x:first${name}`, ...IDS } }]));
  for (const suite of SUITES) {
    const { proof } = await issueWithSuite(suite, credential({ id: "did:example:s" }));
    for (const document of [poison, ring, ...orders]) {
      await assert.rejects(issueWithSuite(suite, document), LOOK_THE_SAME);
      await assert.rejects(verifyCredentialDocument({ ...document, proof }), { status: 400 });
    }
  }
});

test("all proofs in a request share one canonicalization budget", { timeout: 20_000 }, async () => {
  // Every proof has a graph of its own. This one is affordable once, but not forty times.
  const document = credential({ id: "did:example:s" });
  const proof = await signProof(document, { "urn:x:q": linked(5) });
  await verifyCredentialDocument({ ...document, proof });
  await assert.rejects(verifyCredentialDocument({ ...document, proof: range(40, () => proof) }), { status: 400 });
});

test("credentials with repeated structure can be issued and verified with either suite", async () => {
  const group = () => ({ "urn:x:part": [{ "urn:x:label": "same" }, { "urn:x:label": "same" }] });
  for (const suite of SUITES) {
    await verifyCredentialDocument(await issueWithSuite(suite, credential({ id: "did:example:s", "urn:x:group": [group(), group()] })));
  }
});

test("documents beyond the processing limits are refused before any JSON-LD work", { timeout: 20_000 }, async () => {
  const issue = (document: unknown) => issueWithSuite("eddsa-rdfc-2022", document);
  let nested: unknown = "leaf";
  for (let i = 0; i < 50_000; i++) nested = { p: nested };
  await assert.rejects(issue(credential({ id: "did:example:s", "urn:x:p": nested })), /nested too deeply/);
  await assert.rejects(issue(credential(range(2_500, (i) => ({ id: `did:example:${i}` })))), /too many values/);
  const terms = (count: number) => Object.fromEntries(range(count, (i) => [`t${i}`, `urn:x:${i}`]));
  await assert.rejects(issue(credential({ id: "did:example:s" }, range(128, () => terms(1)))), /too many contexts/);
  await assert.rejects(issue(credential({ id: "did:example:s" }, [terms(1_000)])), /too many contexts/);
  // The limits leave room for a large credential.
  const large = await issue(credential(range(1_000, (i) => ({ id: `did:example:${i}`, name: `Person ${i}` })))) as { proof: Record<string, unknown> };
  await verifyCredentialDocument(large);
  await assert.rejects(verifyCredentialDocument({ ...large, proof: range(65, () => large.proof) }), /too many proofs/);
  const chain = range(3, (i) => ({ ...large.proof, id: `urn:p:${i}`, previousProof: "urn:p:0" }));
  await assert.rejects(verifyCredentialDocument({ ...large, proof: chain }), /too large for its proof chain/);
  await assert.rejects(verifyPresentationDocument({ verifiableCredential: range(65, () => large) }), /too many values/);
});

test("contexts inside term definitions are limited by how often they are applied", { timeout: 20_000 }, async () => {
  // Each level of nesting processes the context of "part" again: 60 chains of 80 levels took 24 seconds.
  const chains = (count: number, context: unknown) => {
    const chain = () => range(80, () => 0).reduce<unknown>((inner) => ({ part: inner }), { id: "urn:x:end" });
    return credential({ id: "did:example:s", "urn:x:q": range(count, chain) }, [{ part: { "@id": "urn:x:part", "@context": context } }]);
  };
  const terms = Object.fromEntries(range(900, (i) => [`t${i}`, `urn:x:${i}`]));
  for (const context of [terms, "https://www.w3.org/ns/credentials/v2", { "@import": "https://www.w3.org/ns/credentials/v2" }]) {
    await assert.rejects(issueWithSuite("eddsa-rdfc-2022", chains(20, context)), /too large for its contexts/);
  }
  await verifyCredentialDocument(await issueWithSuite("eddsa-rdfc-2022", chains(20, { note: "urn:x:note" })));
  // The published context defines this type with a context of its own. Every use copies all 900 terms.
  const typed = (count: number) => credential({ id: "did:example:s", "urn:x:q": range(count, () => ({ type: "DataIntegrityProof" })) }, [terms]);
  await assert.rejects(issueWithSuite("eddsa-rdfc-2022", typed(2_000)), /too large for its contexts/);
  await issueWithSuite("eddsa-rdfc-2022", typed(100));
});

test("overlong proof values and document URLs are refused before they are decoded", { timeout: 20_000 }, async () => {
  const signed = await issueWithSuite("eddsa-rdfc-2022", credential({ id: "did:example:s" }));
  const proof = signed.proof as { proofValue: string; verificationMethod: string };
  const long = "2".repeat(1_000_000);
  await assert.rejects(verifyCredentialDocument({ ...signed, proof: { ...proof, proofValue: `z${long}` } }), /proofValue is too long/);
  await assert.rejects(verifyCredentialDocument({ ...signed, proof: { ...proof, verificationMethod: `did:key:z6Mk${long}` } }), { status: 400 });
  await assert.rejects(documentLoader(`did:key:z6Mk${long}`), /URL is too long/);
});

test("every checkable proof in a set has to verify", async () => {
  const document = credential({ id: "did:example:s" });
  const eddsa = await issueWithSuite("eddsa-rdfc-2022", document);
  const ecdsa = await issueWithSuite("ecdsa-rdfc-2019", document);
  const foreign = await issueWithSuite("ecdsa-rdfc-2019", credential({ id: "did:example:someone-else" }));
  const withProofs = (...proof: unknown[]) => ({ ...document, proof });
  await verifyCredentialDocument(withProofs(eddsa.proof, ecdsa.proof));
  await assert.rejects(verifyCredentialDocument(withProofs(eddsa.proof, foreign.proof)), /a proof on the document did not verify/);
  await assert.rejects(verifyCredentialDocument(withProofs(foreign.proof, eddsa.proof)), /a proof on the document did not verify/);
  // An unknown cryptosuite cannot be checked. It neither blocks nor vouches for the credential.
  const unknown = { ...(eddsa.proof as object), id: "urn:p:unknown", cryptosuite: "future-suite-2099" };
  await verifyCredentialDocument(withProofs(eddsa.proof, unknown));
  await assert.rejects(verifyCredentialDocument(withProofs(unknown)));
});

test("both suites canonicalize alike, so a document is processed once for all of its proofs", async (t) => {
  const document = credential({ id: "did:example:s", "urn:x:note": "tab\there", "urn:x:n": 1.5, name: { "@value": "\u05e9\u05dc\u05d5\u05dd", "@language": "he", "@direction": "rtl" } });
  const [eddsaForm, ecdsaForm] = await Promise.all([eddsaRdfc2022, ecdsaRdfc2019].map((suite) =>
    (suite.canonize as (input: object, options: object) => Promise<string>)(document, { documentLoader })));
  assert.match(eddsaForm!, /i18n#he_rtl/);
  assert.equal(eddsaForm, ecdsaForm);

  const proof = await Promise.all(SUITES.map(async (suite) => (await issueWithSuite(suite, document)).proof));
  const canonize = t.mock.method(eddsaRdfc2022 as { canonize: () => Promise<string> }, "canonize");
  await verifyCredentialDocument({ ...document, proof });
  assert.equal(canonize.mock.callCount(), 3); // the document and each proof
});

test("a chained proof is checked together with the proofs it names", async () => {
  const document = credential({ id: "did:example:s" });
  const sign = (proof: Record<string, unknown>, covered: unknown[]) => signProof(document, proof, covered);
  const first = await sign({ id: "urn:p:1" }, []);
  const second = await sign({ id: "urn:p:2", previousProof: "urn:p:1" }, [first]);
  const third = await sign({ previousProof: ["urn:p:1", "urn:p:2"] }, [first, second]);
  await verifyCredentialDocument({ ...document, proof: [first, second, third] });
  // A signature that leaves out the earlier proof is not a chained proof.
  const unchained = await sign({ id: "urn:p:2", previousProof: "urn:p:1" }, []);
  await assert.rejects(verifyCredentialDocument({ ...document, proof: [first, unchained] }), /a proof on the document did not verify/);
  await assert.rejects(verifyCredentialDocument({ ...document, proof: [second] }), { status: 400 });
  // The proof a chain refers to has to be one that was checked.
  const unknown = { ...first, cryptosuite: "future-suite-2099" };
  const onUnknown = await sign({ previousProof: "urn:p:1" }, [unknown]);
  await assert.rejects(verifyCredentialDocument({ ...document, proof: [unknown, onUnknown] }), /was not verified/);
});

test("relatedResource accepts every digest form in the specifications and requires all of them to match", async (t) => {
  resolveTo(t, "203.0.113.7");
  await serve(t, (_request, response) => { response.end("abc"); });
  const digest = (name: string) => createHash(name).update("abc").digest();
  const sri = (name: string) => `${name}-${digest(name).toString("base64")}`;
  const check = (digests: Record<string, unknown>) =>
    prepareCredential({ ...unsigned, relatedResource: { id: "https://forms.example/", ...digests } }, "did:example:issuer");
  // Multihash of SHA2-256("abc") in base58btc and base64url, worked out separately from this code.
  const base58 = "zQmatYkNGZnELf8cAGdyJpUca2PyY4szai3RHyyWofNY1pY";
  const base64url = `u${Buffer.from(`1220${digest("sha256").toString("hex")}`, "hex").toString("base64url")}`;
  assert.match(base64url, /^uEiC/);
  for (const value of [base58, base64url, [base58, base64url], `u${digest("sha256").toString("base64url")}`]) {
    await check({ digestMultibase: value });
  }
  for (const value of [sri("sha256"), sri("sha384"), sri("sha512"), ` ${sri("sha256")}  ${sri("sha512")} `]) await check({ digestSRI: value });
  const wrong = `sha384-${createHash("sha384").update("abd").digest("base64")}`;
  for (const value of [wrong, `${sri("sha384")} ${wrong}`, sri("sha1"), "", 7]) await assert.rejects(check({ digestSRI: value }), /digestSRI does not match/);
  for (const value of [[], [base58, "uAAAA"], null]) await assert.rejects(check({ digestMultibase: value }), /digestMultibase does not match/);
  await assert.rejects(check({}), /requires digestSRI or digestMultibase/);
});

test("relatedResource does not reach internal addresses", async (t) => {
  const { urls } = await serve(t, (_request, response) => { response.end("abc"); });
  const digestSRI = `sha384-${createHash("sha384").update("abc").digest("base64")}`;
  const check = (id: string) => prepareCredential({ ...unsigned, relatedResource: { id, digestSRI } }, "did:example:issuer");
  const internal = ["127.0.0.1", "127.1", "0x7f000001", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "[::1]", "[::]", "[fd00::1]", "[fe80::1]", "[::ffff:10.0.0.1]"];
  // Addresses that lead to internal IPv4 addresses through a gateway: NAT64 and 6to4.
  internal.push("[64:ff9b::10.0.0.1]", "[64:ff9b::a9fe:a9fe]", "[64:ff9b:1::a00:1]", "[2002:a00:1::1]");
  for (const host of internal) {
    await assert.rejects(check(`https://${host}/`), /not public/, host);
  }
  const lookup = resolveTo(t, "203.0.113.7", "10.0.0.5");
  await assert.rejects(check("https://mixed.example/"), /not public/);
  // Without an address that was checked, there is nothing to connect to.
  lookup.mock.mockImplementation(async () => { throw new Error("ENOTFOUND"); });
  await assert.rejects(check("https://unresolved.example/"), /ENOTFOUND/);
  assert.deepEqual(urls, []);
  // 198.18.0.0/15 is what a local DNS proxy returns for a public name. A public IPv4 address behind NAT64 is fine too.
  for (const address of ["198.18.4.53", "64:ff9b::cb00:7107"]) {
    lookup.mock.mockImplementation(async () => [{ address, family: address.includes(":") ? 6 : 4 }]);
    await check(`https://proxied-${urls.length}.example/`);
  }
  assert.equal(urls.length, 2);
});

test("requests with invalid UTF-8 or a non-string date are refused", async (t) => {
  const started = await startVcApi({ port: 0 });
  t.after(() => { started.server.close(); });
  const text = JSON.stringify({ credential: credential({ id: "did:example:s", "urn:x:note": "@" }) });
  const body = Buffer.from(text);
  body[text.indexOf("@\"")] = 0xff;
  const response = await fetch(`http://${started.host}:${started.port}/vc-api/credentials/issue`, { method: "POST", body });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { verified: false, errors: ["request body is not valid UTF-8"] });
  await assert.rejects(issueWithSuite("eddsa-rdfc-2022", { ...credential({ id: "did:example:s" }), validFrom: ["2026-01-01T00:00:00Z"] }), /validFrom must be/);
});

test("issuer keys follow the environment", async (t) => {
  const name = "RWAIX_VC_EDDSA_SEED_HEX";
  const before = process.env[name];
  t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  delete process.env[name];
  const initial = await loadIssuers();
  assert.equal(await loadIssuers(), initial, "derived once for the same environment");
  process.env[name] = "11".repeat(32);
  assert.notEqual((await loadIssuers()).eddsa.did, initial.eddsa.did);
  process.env[name] = "not hex";
  await assert.rejects(loadIssuers(), /must be 32 bytes of hex/);
  delete process.env[name];
  assert.equal((await loadIssuers()).eddsa.did, initial.eddsa.did);
});
