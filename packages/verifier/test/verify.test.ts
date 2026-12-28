import assert from "node:assert/strict";
import { test } from "node:test";
import type { EvaluationInput } from "@rwaix/policy-engine";
import { digestPrefixed, keyFromSeed, signJws } from "@rwaix/protocol";
import { issueReceipt, verifyReceipt } from "../src/index.js";

const verifier = keyFromSeed("receipt-verifier");
const input: EvaluationInput = {
  context: {
    schemaId: "rwaix.context.v1", audience: "aud", purpose: "purpose", objectRef: { objectId: "obj-1", bindingVersion: "1" },
    requestedAction: "read", domain: "unit", challengeNonce: "nonce-1234", deadline: "2026-10-12T00:00:00Z", policyVersion: "1.0.0",
  },
  policy: {
    schemaId: "rwaix.policy.v1", policyId: "unit", version: "1.0.0", unknownField: "REJECT",
    budget: { maxNodes: 4, maxEdges: 4, maxDepth: 2, maxSteps: 50, timeoutMs: 20 }, allowedFields: [],
    rules: [{ id: "audience", predicate: "audienceEquals", params: { audience: "aud" } }],
  },
  graph: { schemaId: "rwaix.evidence.graph.v1", graphId: "g1", nodes: [], edges: [] },
  statusSnapshot: { schemaId: "rwaix.status.snapshot.v1", snapshotId: "snap-1", asOf: "2026-10-11T00:00:00Z", entries: [] },
  terms: {}, evaluationTime: "2026-10-11T00:00:00Z", startedAtMs: 0, nowMs: 1,
};

test("a replay checks every claim in the receipt, not only its decision", () => {
  const { receipt, proof } = issueReceipt(input, verifier);
  assert.equal(verifyReceipt({ receipt, proof, replay: input }).replayed, true);
  const other = digestPrefixed("other");
  for (const change of [
    { objectVersion: "2" }, { validUntil: "2099-01-01T00:00:00Z" }, { evaluatedAt: "2026-10-10T00:00:00Z" }, { stateReference: "snap-2" },
    { contextDigest: other }, { evidenceRoot: other }, { statusSnapshotRef: other }, { decisionRef: other }, { receiptId: "rcpt-other" },
  ]) {
    const altered = { ...receipt, ...change };
    const signed = { receipt: altered, proof: signJws(verifier, altered) };
    assert.equal(verifyReceipt(signed).replayed, false);
    assert.throws(() => verifyReceipt({ ...signed, replay: input }), { name: "ProtocolError", code: "DECISION_MISMATCH" }, Object.keys(change)[0]);
  }
});
