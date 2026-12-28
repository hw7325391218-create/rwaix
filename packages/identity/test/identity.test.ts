import assert from "node:assert/strict";
import { test } from "node:test";
import { ManualClock, ProtocolError, keyFromSeed, signJws } from "@rwaix/protocol";
import { AccountRecovery, base58btc, didDocument, didKey, didKeyEd25519, didKeyFromSigner, didWeb, issueCredential, issuerKeys, localResolver, publicKeyFromDidKey, verifyCredential } from "../src/index.js";
import { base58btcDecode } from "../src/did.js";

test("did:key round-trips and did:web document publishes the same key", () => {
  const key = keyFromSeed("did-subject");
  const did = didKeyFromSigner(key);
  assert.equal(did.startsWith("did:key:zDna"), true);
  assert.equal(didKey(key.publicKey), did);
  assert.deepEqual(publicKeyFromDidKey(did), key.publicKey);
  const edDid = didKeyEd25519(new Uint8Array(32).fill(7));
  assert.equal(edDid.startsWith("did:key:z6Mk"), true);
  const web = didWeb("127.0.0.1:8787");
  assert.equal(web, "did:web:127.0.0.1%3A8787");
  assert.equal(didWeb("example.com"), "did:web:example.com");
  assert.equal(didWeb("example.com:app"), "did:web:example.com:app");
  assert.equal(didWeb("example.com:3000:app"), "did:web:example.com%3A3000:app");
  const document = didDocument(web, key.publicKey);
  assert.equal(document.assertionMethod[0], `${web}#key-1`);
});

test("VC verification binds the issuer DID to the JWS key", () => {
  const key = keyFromSeed("vc-issuer");
  const did = didKeyFromSigner(key);
  const jws = issueCredential(key, did, {
    schemaId: "rwaix.vc.v1",
    "@context": ["https://www.w3.org/ns/credentials/v2"],
    type: ["VerifiableCredential", "QualificationCredential"],
    issuer: did,
    validFrom: "2026-10-01T00:00:00Z",
    validUntil: "2026-12-01T00:00:00Z",
    credentialSubject: { id: "did:key:zsubject", claims: { qualificationId: "qual-architect" } },
    credentialStatus: { type: "BitstringStatusListEntry", statusPurpose: "revocation", statusListIndex: "7", statusListCredential: "https://rwaix.example/status/1" },
  });
  const verified = verifyCredential(jws, localResolver());
  assert.equal(verified.signer, key.publicRef);
  assert.equal(verified.credential.credentialSubject.claims.qualificationId, "qual-architect");
});

test("recovery rotates the controller after delay and does not restore credentials or move assets", () => {
  const clock = new ManualClock("2026-10-11T00:00:00Z");
  const recovery = new AccountRecovery(clock);
  recovery.register({ accountId: "acct-1", controller: "controller-old", guardians: ["g1", "g2", "g3"], threshold: 2, delaySeconds: 86400 });
  recovery.revokeCredential("cred-1");
  const balances = { dcnft: 1n, rwaix: 5n };
  const request = recovery.propose("rec-1", "acct-1", "controller-new", "g1");
  assert.equal(request.notices.length, 1);
  assert.throws(() => recovery.execute("rec-1"), (error: unknown) => error instanceof ProtocolError);
  recovery.approve("rec-1", "g2");
  assert.throws(() => recovery.execute("rec-1"), (error: unknown) => error instanceof ProtocolError && error.code === "STATE_CONFLICT");
  clock.set("2026-10-12T00:00:00Z");
  const executed = recovery.execute("rec-1");
  assert.equal(executed.controller, "controller-new");
  assert.equal(executed.previousController, "controller-old");
  assert.equal(executed.controllerVersion, 2);
  assert.equal(executed.assetsMoved, false);
  assert.equal(executed.credentialsRestored, false);
  assert.equal(recovery.isRevoked("cred-1"), true);
  assert.equal(balances.dcnft, 1n);
  const frozen = new AccountRecovery(new ManualClock("2026-10-11T00:00:00Z"));
  frozen.register({ accountId: "acct-2", controller: "controller", guardians: ["g1", "g2"], threshold: 1, delaySeconds: 0 });
  frozen.propose("rec-2", "acct-2", "attacker", "g1");
  frozen.freeze("rec-2", "controller");
  assert.throws(() => frozen.execute("rec-2"), (error: unknown) => error instanceof ProtocolError && error.message.includes("frozen"));
  frozen.removeGuardian("acct-2", "g1", "controller");
  assert.equal(frozen.view("acct-2").guardians.includes("g1"), false);
});

test("recovery rejects invalid thresholds and delays", () => {
  const recovery = new AccountRecovery(new ManualClock("2026-10-11T00:00:00Z"));
  const policy = { accountId: "acct", controller: "owner", guardians: ["g1", "g2"], threshold: 1, delaySeconds: 0 };
  const invalid = (error: unknown) => error instanceof ProtocolError && error.code === "SCHEMA_INVALID";
  for (const threshold of [0, 1.5, 3, NaN, Infinity]) {
    assert.throws(() => recovery.register({ ...policy, threshold }), invalid);
  }
  for (const delaySeconds of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => recovery.register({ ...policy, delaySeconds }), invalid);
  }
  const farFuture = new AccountRecovery(new ManualClock("9999-12-31T23:59:59Z"));
  farFuture.register({ ...policy, delaySeconds: 1 });
  assert.throws(() => farFuture.propose("pending", "acct", "replacement", "g1"), invalid);
});

test("removing the last guardian cannot authorize a pending recovery", () => {
  const recovery = new AccountRecovery(new ManualClock("2026-10-11T00:00:00Z"));
  recovery.register({ accountId: "acct", controller: "owner", guardians: ["g1"], threshold: 1, delaySeconds: 0 });
  recovery.propose("pending", "acct", "replacement", "g1");
  recovery.removeGuardian("acct", "g1", "owner");
  assert.throws(() => recovery.execute("pending"), (error: unknown) => error instanceof ProtocolError && error.code === "UNAUTHORIZED");
  assert.equal(recovery.view("acct").controller, "owner");
});

test("a second recovery request does not outlive the controller it was raised against", () => {
  const clock = new ManualClock("2026-10-11T00:00:00Z");
  const recovery = new AccountRecovery(clock);
  const policy = { accountId: "acct", controller: "old", guardians: ["g1", "g2"], threshold: 2, delaySeconds: 60 };
  const conflict = { name: "ProtocolError", code: "STATE_CONFLICT" };
  recovery.register(policy);
  assert.throws(() => recovery.register({ ...policy, controller: "intruder", threshold: 1 }), conflict);
  for (const [requestId, controller] of [["first", "new"], ["second", "attacker"]] as const) {
    recovery.propose(requestId, "acct", controller, "g1");
    recovery.approve(requestId, "g2");
  }
  clock.set("2026-10-11T00:01:00Z");
  assert.equal(recovery.execute("first").controllerVersion, 2);
  assert.throws(() => recovery.execute("second"), conflict);
  assert.throws(() => recovery.approve("second", "g2"), conflict);
  assert.throws(() => recovery.freeze("second", "g2"), conflict);
  assert.deepEqual([recovery.view("acct").controller, recovery.view("acct").controllerVersion], ["new", 2]);
});

test("callers cannot change recovery state through returned objects", () => {
  const recovery = new AccountRecovery(new ManualClock("2026-10-11T00:00:00Z"));
  const registered = recovery.register({ accountId: "acct", controller: "owner", guardians: ["g1", "g2"], threshold: 2, delaySeconds: 0 });
  registered.threshold = 1;
  recovery.view("acct").guardians.push("intruder");
  recovery.propose("request", "acct", "new", "g1").approvals.push("g2");
  assert.throws(() => recovery.execute("request"), { name: "ProtocolError", code: "UNAUTHORIZED" });
  assert.deepEqual(recovery.view("acct").guardians, ["g1", "g2"]);
});

test("credential verification reports malformed input and checks keys and validity", () => {
  const key = keyFromSeed("vc-issuer");
  const did = didKeyFromSigner(key);
  const credential = {
    schemaId: "rwaix.vc.v1" as const, "@context": ["https://www.w3.org/ns/credentials/v2"], type: ["VerifiableCredential"], issuer: did,
    validFrom: "2026-10-01T00:00:00Z", validUntil: "2026-12-01T00:00:00Z", credentialSubject: { id: "did:key:zsubject", claims: {} },
  };
  const jws = issueCredential(key, did, credential);
  const text = (value: string) => Buffer.from(value).toString("base64url");
  for (const [token, code] of [
    [`e30.${text("not json")}.x`, "SIGNATURE_INVALID"], [`e30.${text("null")}.x`, "SCHEMA_INVALID"],
    [signJws(key, { ...credential, type: "VerifiableCredential" }), "SCHEMA_INVALID"], [signJws(key, { ...credential, issuer: "constructor" }), "NOT_FOUND"],
  ] as const) {
    assert.throws(() => verifyCredential(token, localResolver()), { name: "ProtocolError", code });
  }
  assert.equal(verifyCredential(jws, localResolver(), "2026-12-01T00:00:00Z").signer, key.publicRef);
  assert.throws(() => verifyCredential(jws, localResolver(), "2026-12-01T00:00:01Z"), { name: "ProtocolError", code: "EXPIRED" });

  // Only keys listed for assertions count, wherever they are in the document.
  const issuer = "did:web:issuer.example";
  const listed = didDocument(issuer, key.publicKey);
  const other = { ...didDocument(issuer, keyFromSeed("other").publicKey).verificationMethod[0], id: `${issuer}#key-0` };
  const signed = issueCredential(key, issuer, { ...credential, issuer });
  const document = { ...listed, verificationMethod: [other, ...listed.verificationMethod] };
  assert.equal(verifyCredential(signed, localResolver({ [issuer]: document })).signer, key.publicRef);
  assert.throws(() => verifyCredential(signed, localResolver({ [issuer]: { ...document, assertionMethod: [other.id] } })), { name: "ProtocolError", code: "SIGNATURE_INVALID" });

  assert.deepEqual(issuerKeys(localResolver({ [issuer]: document }), issuer), [key.publicRef]);
  assert.deepEqual(issuerKeys(localResolver(), did), [key.publicRef]);
  assert.throws(() => issuerKeys(localResolver(), issuer), { name: "ProtocolError", code: "NOT_FOUND" });
});

test("base58 keeps leading zero bytes and did:key refuses oversized input", () => {
  for (const bytes of [[], [0], [0, 0], [0, 0, 1], [255, 0]]) assert.deepEqual([...base58btcDecode(base58btc(new Uint8Array(bytes)))], bytes);
  assert.equal(base58btc(new Uint8Array(2)), "11");
  assert.throws(() => publicKeyFromDidKey(`did:key:z${"2".repeat(1_000_000)}`), { name: "ProtocolError", code: "SCHEMA_INVALID" });
});
