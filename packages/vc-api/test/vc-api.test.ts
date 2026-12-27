import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { test } from "node:test";
import { issueWithSuite, startVcApi, verifyCredentialDocument } from "../src/index.js";
import { prepareCredential } from "../src/validate.js";

const unsigned = {
  "@context": ["https://www.w3.org/ns/credentials/v2"],
  type: ["VerifiableCredential"],
  credentialSubject: { id: "did:example:subject" },
};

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
  const stub = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    return new Response("abc");
  });
  const check = (sri: string, multi: string) => prepareCredential({
    ...unsigned, relatedResource: { id, digestSRI: sri, digestMultibase: multi },
  }, "did:example:issuer");
  await check(digestSRI, digestMultibase);
  await assert.rejects(check("wrong", digestMultibase), /digestSRI does not match/);
  await assert.rejects(check(digestSRI, "wrong"), /digestMultibase does not match/);
  assert.equal(stub.mock.callCount(), 1);
  for (let i = 0; i < 64; i++) {
    await prepareCredential({ ...unsigned, relatedResource: { id: `${id}/${i}`, digestSRI } }, "did:example:issuer");
  }
  await check(digestSRI, digestMultibase);
  assert.equal(stub.mock.callCount(), 66, "oldest entry was evicted");
});

test("relatedResource cancels oversized streams and bounds per-credential requests", async (t) => {
  let cancelled = false;
  const stub = t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(250_001)); },
    cancel() { cancelled = true; },
  })));
  const resource = { id: "https://resource.example/large", digestSRI: "wrong" };
  const check = (relatedResource: unknown) => prepareCredential({ ...unsigned, relatedResource }, "did:example:issuer");
  await assert.rejects(check(Array(17).fill(resource)), /too many related resources/);
  await assert.rejects(check({ ...resource, id: "http://resource.example/" }), /must be https/);
  await assert.rejects(check(resource), /too large/);
  assert.ok(cancelled);
  assert.equal(stub.mock.callCount(), 1);
});
