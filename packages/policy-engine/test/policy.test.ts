import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluatePolicy, type EvaluationInput, type TrustPolicy } from "@rwaix/policy-engine";
import { digestPrefixed } from "@rwaix/protocol";

const digest = digestPrefixed({ v: 1 });

function policy(over: Partial<TrustPolicy> = {}): TrustPolicy {
  return {
    schemaId: "rwaix.policy.v1",
    policyId: "unit",
    version: "1.0.0",
    unknownField: "REJECT",
    budget: { maxNodes: 4, maxEdges: 4, maxDepth: 2, maxSteps: 50, timeoutMs: 20 },
    allowedFields: ["challengeId"],
    rules: [{ id: "acyclic", predicate: "graphAcyclic", params: {} }],
    ...over,
  };
}

function input(over: Partial<EvaluationInput> = {}): EvaluationInput {
  return {
    context: {
      schemaId: "rwaix.context.v1",
      audience: "aud",
      purpose: "purpose",
      objectRef: { objectId: "obj-1", bindingVersion: "1" },
      requestedAction: "read",
      domain: "unit",
      subjectRef: "subject-1",
      challengeNonce: "nonce-1234",
      deadline: "2026-10-12T00:00:00Z",
      policyVersion: "1.0.0",
    },
    policy: policy(),
    graph: {
      schemaId: "rwaix.evidence.graph.v1",
      graphId: "g1",
      nodes: [
        { nodeId: "n1", nodeType: "OBSERVATION", sourceId: "s1", controllerId: "c1", contentDigest: digest, capturedAt: "2026-10-11T00:00:00Z", payload: { challengeId: "c" } },
      ],
      edges: [],
    },
    statusSnapshot: { schemaId: "rwaix.status.snapshot.v1", snapshotId: "snap-1", asOf: "2026-10-11T00:00:00Z", entries: [{ subjectRef: "subject-1", status: "ACTIVE" }] },
    terms: { challengeId: "c" },
    evaluationTime: "2026-10-11T00:00:00Z",
    startedAtMs: 0,
    nowMs: 1,
    ...over,
  };
}

test("cycle is an explicit deny and over-depth is an error", () => {
  const cyclic = input();
  cyclic.graph.nodes.push({ nodeId: "n2", nodeType: "OBSERVATION", sourceId: "s1", controllerId: "c1", contentDigest: digest, payload: {} });
  cyclic.graph.edges.push(
    { edgeId: "e1", edgeType: "BASED_ON", from: "n1", to: "n2" },
    { edgeId: "e2", edgeType: "BASED_ON", from: "n2", to: "n1" },
  );
  const denied = evaluatePolicy(cyclic);
  assert.equal(denied.ok, true);
  if (denied.ok) {
    assert.equal(denied.decision.decision, "DENY");
    assert.ok(denied.decision.reasonCodes.includes("GRAPH_CYCLE"));
  }
  const deep = input();
  deep.policy = policy({ budget: { maxNodes: 8, maxEdges: 8, maxDepth: 2, maxSteps: 50, timeoutMs: 20 } });
  deep.graph.nodes = ["n1", "n2", "n3"].map((nodeId) => ({
    nodeId,
    nodeType: "OBSERVATION",
    sourceId: "s1",
    controllerId: "c1",
    contentDigest: digest,
    payload: {},
  }));
  deep.graph.edges = [
    { edgeId: "e1", edgeType: "BASED_ON", from: "n1", to: "n2" },
    { edgeId: "e2", edgeType: "BASED_ON", from: "n2", to: "n3" },
  ];
  const limited = evaluatePolicy(deep);
  assert.equal(limited.ok, false);
  if (!limited.ok) assert.equal(limited.error, "DEPTH_EXCEEDED");
});

test("timeout, unknown predicate, and unknown field do not become ALLOW", () => {
  const timed = evaluatePolicy(input({ nowMs: 100, startedAtMs: 0 }));
  assert.equal(timed.ok, false);
  if (!timed.ok) assert.equal(timed.error, "TIMEOUT");
  const unknownPred = input();
  unknownPred.policy = policy({ rules: [{ id: "x", predicate: "eval", params: {} }] });
  const pred = evaluatePolicy(unknownPred);
  assert.equal(pred.ok, false);
  if (!pred.ok) assert.equal(pred.error, "UNKNOWN_PREDICATE");
  const extra = input();
  extra.graph.nodes[0]?.payload && (extra.graph.nodes[0].payload.secret = "no");
  const field = evaluatePolicy(extra);
  assert.equal(field.ok, true);
  if (field.ok) {
    assert.equal(field.decision.decision, "DENY");
    assert.ok(field.decision.reasonCodes.includes("UNKNOWN_FIELD"));
  }
  extra.policy.unknownField = "IGNORE_BEHAVIOR_KEEP_SIGNED";
  const ignored = evaluatePolicy(extra);
  assert.ok(ignored.ok);
  assert.equal(ignored.decision.decision, "ALLOW");
  assert.equal(ignored.decision.dependencyGraphDigest, digestPrefixed(extra.graph));
});

test("predicate names and required parameters must be own properties", () => {
  const request = input();
  request.policy.rules = [{ id: "x", predicate: "constructor", params: {} }];
  const unknown = evaluatePolicy(request);
  assert.ok(!unknown.ok);
  assert.equal(unknown.error, "UNKNOWN_PREDICATE");

  request.policy.rules = [{ id: "x", predicate: "requiredPresent", params: Object.create({ fields: ["challengeId"] }) }];
  const missing = evaluatePolicy(request);
  assert.ok(!missing.ok);
  assert.equal(missing.error, "SCHEMA_INVALID");
});

test("terms and evidence can explicitly supply a name inherited from Object.prototype", () => {
  const request = input();
  request.policy.allowedFields = ["constructor"];
  request.policy.rules = [
    { id: "present", predicate: "requiredPresent", params: { fields: ["constructor"] } },
    { id: "equals", predicate: "fieldEquals", params: { field: "constructor", equals: "value" } },
    { id: "scope", predicate: "domainScopeMatch", params: { fields: ["constructor"] } },
  ];
  const node = request.graph.nodes[0];
  node.payload = {};
  const missing = evaluatePolicy(request);
  assert.ok(missing.ok);
  assert.equal(missing.decision.decision, "INDETERMINATE");
  assert.ok(missing.decision.predicateResults.every((result) => result.reasonCode === "MISSING_REQUIRED_FIELD"));

  request.terms = { constructor: "value" };
  const inherited = evaluatePolicy(request);
  assert.ok(inherited.ok);
  assert.equal(inherited.decision.decision, "INDETERMINATE");
  node.payload = { constructor: "value" };
  const supplied = evaluatePolicy(request);
  assert.ok(supplied.ok);
  assert.equal(supplied.decision.decision, "ALLOW");
});

test("domain scope ignores non-string evidence and rejects conflicting strings", () => {
  const request = input();
  request.policy.rules = [{ id: "scope", predicate: "domainScopeMatch", params: { fields: ["challengeId"] } }];
  const node = request.graph.nodes[0];
  node.payload = { challengeId: 1 };
  const missing = evaluatePolicy(request);
  assert.ok(missing.ok);
  assert.equal(missing.decision.decision, "INDETERMINATE");
  request.graph.nodes.push({ ...node, nodeId: "n2", payload: { challengeId: "c" } });
  const matched = evaluatePolicy(request);
  assert.ok(matched.ok);
  assert.equal(matched.decision.decision, "ALLOW");
  request.graph.nodes.push({ ...node, nodeId: "n3", payload: { challengeId: "other" } });
  const conflict = evaluatePolicy(request);
  assert.ok(conflict.ok);
  assert.deepEqual(conflict.decision.reasonCodes, ["DOMAIN_POLICY_SCOPE_MISMATCH"]);
});

test("a subject passes the status rule only when every current entry allows it", () => {
  const request = input();
  request.policy.rules = [{ id: "status", predicate: "statusNotIn", params: { forbidden: ["REVOKED", "SUSPENDED", "EXPIRED"] } }];
  const reasons = (...entries: Array<{ status: string; validUntil?: string }>) => {
    request.statusSnapshot.entries = [{ subjectRef: "other", status: "REVOKED" }, ...entries.map((entry) => ({ subjectRef: "subject-1", ...entry }))];
    const result = evaluatePolicy(request);
    assert.ok(result.ok);
    return [result.decision.decision, ...result.decision.reasonCodes];
  };
  const active = { status: "ACTIVE" };
  assert.deepEqual(reasons(active, { status: "REVOKED" }), ["DENY", "STATUS_REVOKED"]);
  assert.deepEqual(reasons({ status: "SUSPENDED" }, active), ["DENY", "STATUS_SUSPENDED"]);
  assert.deepEqual(reasons(active, active), ["ALLOW", "OK"]);
  assert.deepEqual(reasons({ ...active, validUntil: "2026-10-11T00:00:00Z" }), ["ALLOW", "OK"]);
  assert.deepEqual(reasons({ ...active, validUntil: "2026-10-10T23:59:59Z" }), ["INDETERMINATE", "STATUS_UNAVAILABLE"]);
  assert.deepEqual(reasons({ status: "REVOKED", validUntil: "2026-10-10T23:59:59Z" }), ["DENY", "STATUS_REVOKED"]);
});

test("times that are not UTC timestamps cannot satisfy a comparison", () => {
  const deadline = input();
  deadline.policy.rules = [{ id: "deadline", predicate: "deadlineNotPassed", params: {} }];
  deadline.context.deadline = "never";
  for (const request of [deadline, input({ evaluationTime: "2026-02-30T00:00:00Z" })]) {
    const result = evaluatePolicy(request);
    assert.ok(!result.ok);
    assert.equal(result.error, "SCHEMA_INVALID");
  }
});
