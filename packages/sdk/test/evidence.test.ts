import assert from "node:assert/strict";
import { test } from "node:test";
import { digestPrefixed, signJws, type P256Key } from "@rwaix/protocol";
import { ReferenceService } from "@rwaix/sdk";
import { NOW, evaluation, keys, policy, snapshot, world } from "./world.js";

const ISSUER = "did:web:issuer.example";
const checkedEvidence = { issuerKeys: (did: string) => (did === ISSUER ? [keys.issuer.publicRef] : []) };

function credential(over: Record<string, unknown> = {}) {
  const claims = { territory: "CN", salary: "91234" };
  return {
    schemaId: "rwaix.credential.v1", issuer: ISSUER, subjectRef: "subject", claimsDigest: digestPrefixed(claims), claims, schemaRef: "rwaix.claims.license.v1",
    validFrom: "2026-10-01T00:00:00Z", validUntil: "2026-11-01T00:00:00Z", statusRef: "status", proofSuite: "jws-p256", ...over,
  };
}
const signed = (body: ReturnType<typeof credential>, key: P256Key = keys.issuer) => ({ ...body, proof: signJws(key, body) });

/** A license credential, and an observation of the provider that is based on it. */
function graph(body = credential(), { cred = {}, obs = {} }: Record<string, Record<string, unknown>> = {}) {
  return {
    schemaId: "rwaix.evidence.graph.v1",
    graphId: "graph",
    nodes: [
      { nodeId: "cred", nodeType: "CREDENTIAL", sourceId: "issuer", controllerId: "holder", contentDigest: digestPrefixed(body), issuer: body.issuer, payload: { territory: "CN" }, ...cred },
      { nodeId: "obs", nodeType: "OBSERVATION", sourceId: "device", controllerId: keys.provider.publicRef, contentDigest: digestPrefixed({ run: 1 }), capturedAt: NOW, payload: { result: "ok" }, ...obs },
    ],
    edges: [{ edgeId: "e1", edgeType: "BASED_ON", from: "obs", to: "cred" }],
  };
}

const licensed = policy(
  { id: "issuer", predicate: "issuerAllowlist", params: { issuers: [ISSUER] } },
  { id: "status", predicate: "statusNotIn", params: { forbidden: ["REVOKED", "SUSPENDED", "EXPIRED"] } },
  { id: "scope", predicate: "domainScopeMatch", params: { fields: ["territory"] } },
);
const request = (over: Record<string, unknown> = {}) => evaluation({ policy: licensed, graph: graph(), terms: { territory: "CN" }, ...over });
const outcome = (answer: any) => (typeof answer === "string" ? answer : answer.decision.decision);

test("by default a receipt follows from what the caller supplies, and a checking service refuses the same request", () => {
  assert.equal(outcome(world().ask(keys.stranger, "evaluatePolicy", request())), "ALLOW");
  assert.equal(outcome(world({ checkedEvidence }).ask(keys.stranger, "evaluatePolicy", request())), "EVIDENCE_UNAVAILABLE");
});

test("a checking service needs the issuer's signature and the submission of every controller", () => {
  const { ask, service } = world({ checkedEvidence });
  let id = 0;
  const submit = (key: P256Key, body: Record<string, unknown> = {}) => ask(key, "submitEvidence", { evidenceId: `ev-${(id += 1)}`, graph: graph(), ...body });
  assert.equal(submit(keys.provider, { credential: credential() }), "SIGNATURE_INVALID");
  assert.equal(submit(keys.provider, { credential: signed(credential(), keys.provider) }), "SIGNATURE_INVALID");
  assert.equal(submit(keys.provider, { credential: signed(credential({ issuer: "did:web:unknown.example" })) }), "SIGNATURE_INVALID");
  assert.equal(submit(keys.provider, { credential: signed(credential({ issuer: keys.stranger.publicRef })) }), "SIGNATURE_INVALID");
  assert.equal(submit(keys.provider, { credential: signed(credential({ issuer: keys.provider.publicRef }), keys.stranger) }), "SIGNATURE_INVALID");
  assert.deepEqual((service.toJSON() as any).checkedEvidence, { graphs: [], credentials: [] });

  // The credential speaks for itself, whoever brings it. The observation has to come from the provider.
  assert.equal(submit(keys.stranger, { credential: signed(credential()) }).evidenceRoot, digestPrefixed(graph()));
  assert.equal(outcome(ask(keys.customer, "evaluatePolicy", request())), "EVIDENCE_UNAVAILABLE");
  submit(keys.provider);
  const issued = ask(keys.customer, "evaluatePolicy", request());
  assert.equal(outcome(issued), "ALLOW");
  assert.equal(ask(keys.customer, "verifyReceipt", { receipt: issued.receipt, receiptProof: issued.proof }).signer, keys.verifier.publicRef);

  // A decision against the caller is signed as well.
  assert.equal(outcome(ask(keys.customer, "evaluatePolicy", request({ terms: { territory: "US" } }))), "DENY");

  const state = JSON.stringify((service.toJSON() as any).checkedEvidence);
  assert.ok(state.includes("territory") && !state.includes("91234"), "claims are kept as digests");
});

test("a checking service refuses evidence, subjects, statuses and times that it cannot confirm", () => {
  const { ask, clock, setStatus } = world({ checkedEvidence });
  let id = 0;
  const submit = (body: ReturnType<typeof credential>, nodes = {}) =>
    ask(keys.provider, "submitEvidence", { evidenceId: `ev-${(id += 1)}`, graph: graph(body, nodes), credential: signed(body) });
  const evaluate = (over: Record<string, unknown>) => outcome(ask(keys.customer, "evaluatePolicy", request(over)));
  submit(credential());
  assert.equal(evaluate({}), "ALLOW");

  // A graph that differs from the submitted one, although each of its nodes would pass the policy
  assert.equal(evaluate({ graph: graph(credential(), { obs: { capturedAt: "2026-10-10T23:59:59Z" } }) }), "EVIDENCE_UNAVAILABLE");
  assert.equal(evaluate({ graph: { ...graph(), edges: [] } }), "EVIDENCE_UNAVAILABLE");

  // Submitted by the provider, but the credential does not support what the node says
  for (const [body, nodes] of [
    [credential(), { cred: { payload: { territory: "CN", result: "approved" } } }],
    [credential(), { cred: { payload: { territory: "US" } } }],
    [credential(), { cred: { issuer: keys.stranger.publicRef } }],
    [credential(), { cred: { capturedAt: NOW } }],
    [credential(), { cred: { contentDigest: digestPrefixed({ other: 1 }) } }],
    [credential({ subjectRef: "somebody-else" }), {}],
    [credential({ validUntil: "2026-10-10T23:59:59Z" }), {}],
    [credential({ validFrom: "2026-10-11T00:00:01Z" }), {}],
  ] as const) {
    assert.equal(typeof submit(body, nodes), "object");
    assert.equal(evaluate({ graph: graph(body, nodes) }), "EVIDENCE_UNAVAILABLE");
  }

  // Nor can the caller hide what the credential says about the terms, and state something better in a node of their own.
  const only = (territory: unknown) => credential({ claims: { territory }, claimsDigest: digestPrefixed({ territory }) });
  for (const [body, payload, expected] of [
    [only("US"), { territory: "US" }, "DENY"],
    [only("US"), {}, "EVIDENCE_UNAVAILABLE"],
    [only(["US"]), { territory: ["US"] }, "EVIDENCE_UNAVAILABLE"],
  ] as const) {
    const nodes = { cred: { payload }, obs: { payload: { territory: "CN" } } };
    submit(body, nodes);
    assert.equal(evaluate({ graph: graph(body, nodes) }), expected, JSON.stringify(payload));
  }

  // So a policy that needs a time on every node cannot be shown an old credential as a new one.
  const fresh = policy({ id: "fresh", predicate: "evidenceFresh", params: { maxAgeSeconds: 3600, everyNode: true } });
  for (const [validFrom, decision] of [["2026-10-01T00:00:00Z", "DENY"], ["2026-10-10T23:30:00Z", "ALLOW"]] as const) {
    const nodes = { cred: { capturedAt: validFrom } };
    submit(credential({ validFrom }), nodes);
    assert.equal(evaluate({ policy: fresh, graph: graph(credential({ validFrom }), nodes) }), decision);
  }

  const { context } = request();
  assert.equal(evaluate({ context: { ...context, subjectRef: "somebody-else" } }), "STATE_CONFLICT");
  assert.equal(evaluate({ evaluationTime: "2026-10-10T23:54:59Z" }), "STATE_CONFLICT");
  assert.equal(evaluate({ evaluationTime: "2026-10-11T00:05:01Z" }), "STATE_CONFLICT");
  assert.equal(evaluate({ evaluationTime: "2026-10-10T23:55:00Z" }), "ALLOW");

  assert.equal(evaluate({ statusSnapshot: snapshot("ACTIVE", "unknown") }), "STATUS_UNAVAILABLE");
  assert.equal(evaluate({ statusSnapshot: snapshot("ACTIVE", "subject", "2026-10-11T00:00:01Z") }), "STATUS_STALE");
  assert.equal(evaluate({ statusSnapshot: { ...snapshot("ACTIVE"), entries: [] } }), "INDETERMINATE");
  clock.set("2026-10-11T00:01:00Z");
  setStatus("subject", "REVOKED");
  assert.equal(evaluate({}), "STATUS_STALE");
  assert.equal(evaluate({ statusSnapshot: snapshot("REVOKED") }), "STATUS_STALE");
  assert.equal(evaluate({ statusSnapshot: snapshot("ACTIVE", "subject", "2026-10-11T00:01:00Z") }), "STATUS_STALE");
  assert.equal(evaluate({ statusSnapshot: snapshot("REVOKED", "subject", "2026-10-11T00:01:00Z") }), "DENY");
});

test("a checking service looks up the keys of an issuer again, so a withdrawn key stops counting", () => {
  let current = [keys.issuer.publicRef];
  const { ask } = world({ checkedEvidence: { issuerKeys: () => current } });
  ask(keys.provider, "submitEvidence", { evidenceId: "ev", graph: graph(), credential: signed(credential()) });
  assert.equal(outcome(ask(keys.customer, "evaluatePolicy", request())), "ALLOW");
  current = [keys.stranger.publicRef];
  assert.equal(outcome(ask(keys.customer, "evaluatePolicy", request())), "EVIDENCE_UNAVAILABLE");
});

test("the check takes linear time, so a large request from anyone cannot block the service", () => {
  const { ask } = world({ checkedEvidence });
  const claims = { territory: "CN", ...Object.fromEntries(Array.from({ length: 30_000 }, (_, i) => [`c${i}`, i])) };
  const body = credential({ claims, claimsDigest: digestPrefixed(claims) });
  ask(keys.stranger, "submitEvidence", { evidenceId: "ev", graph: graph(body), credential: signed(body) });
  const [node] = graph(body).nodes;
  const nodes = Array.from({ length: 4_000 }, (_, i) => ({ ...node, nodeId: `n-${i}` }));
  const fields = Array.from({ length: 100_000 }, (_, i) => `f${i}`);
  const large = request({ graph: { ...graph(), nodes, edges: [] }, policy: policy({ id: "scope", predicate: "domainScopeMatch", params: { fields } }) });
  const start = performance.now();
  // All of it passes the check. Only then does the engine apply the budget of the policy.
  assert.equal(outcome(ask(keys.stranger, "evaluatePolicy", large)), "GRAPH_LIMIT_EXCEEDED");
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1_500, `took ${Math.round(elapsed)} ms`);
});

test("checked evidence survives a restart, and receipts from an unchecked service do not lead to payments", () => {
  const plain = world();
  const checking = world({ checkedEvidence });
  const obligation = { obligationId: "obl", tradeId: "t", kind: "SERVICE" as const, assetId: "USD_TEST", approved: 100n, authorized: true };
  for (const { service } of [plain, checking]) service.network.openObligation({ ...obligation });
  const body = credential();
  checking.ask(keys.provider, "submitEvidence", { evidenceId: "ev", graph: graph(), credential: signed(body) });

  const restart = (from: ReferenceService) => {
    const copy = world({ checkedEvidence });
    copy.service.loadJSON(JSON.parse(JSON.stringify(from.toJSON())));
    return copy.service;
  };
  let id = 0;
  const pay = (source: ReturnType<typeof world>, receiptId: string, target: ReferenceService) => {
    id += 1;
    const intent = source.ask(keys.executor, "prepareIntent", {
      idempotencyKey: `pay-${id}`, intentId: `i-${id}`, receiptId, action: "pay", payer: keys.customer.publicRef, payee: keys.provider.publicRef,
      assetId: "USD_TEST", amount: "10", obligationId: "obl", intentNonce: `intent-nonce-${id}`, intentDeadline: "2026-10-12T00:00:00Z", maxStalenessSeconds: "3600",
    }, target);
    return typeof intent === "string" ? intent : intent.state;
  };

  const unchecked = plain.ask(keys.stranger, "evaluatePolicy", request()).receipt.receiptId;
  assert.equal(pay(plain, unchecked, plain.service), "PREPARED");
  assert.equal(pay(plain, unchecked, restart(plain.service)), "STATE_CONFLICT");

  const restarted = restart(checking.service);
  const issued = checking.ask(keys.customer, "evaluatePolicy", request(), restarted);
  assert.equal(outcome(issued), "ALLOW");
  assert.equal(pay(checking, issued.receipt.receiptId, restart(restarted)), "PREPARED");
});
