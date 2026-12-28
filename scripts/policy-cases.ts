import { evaluatePolicy, type EvaluationInput, type TrustPolicy } from "@rwaix/policy-engine";
import { digestPrefixed } from "@rwaix/protocol";

const NOW = "2026-10-11T00:00:00Z";
const contentDigest = digestPrefixed({ v: 1 });

type Node = EvaluationInput["graph"]["nodes"][number];
type Entry = EvaluationInput["statusSnapshot"]["entries"][number];
type Change = Partial<EvaluationInput>;

const node = (nodeId: string, over: Partial<Node> = {}): Node => ({
  nodeId, nodeType: "OBSERVATION", sourceId: "source", controllerId: "controller", contentDigest, ...over,
});

/** Every case replaces some of these top-level members. */
export const base: EvaluationInput = {
  context: {
    schemaId: "rwaix.context.v1",
    audience: "rwaix:licensee",
    purpose: "content.license.verify",
    objectRef: { objectId: "license", bindingVersion: "1" },
    requestedAction: "content.use",
    domain: "content",
    subjectRef: "license",
    challengeNonce: "nonce-0001",
    deadline: "2026-12-01T00:00:00Z",
    policyVersion: "1.0.0",
  },
  policy: {
    schemaId: "rwaix.policy.v1",
    policyId: "vector",
    version: "1.0.0",
    unknownField: "REJECT",
    budget: { maxNodes: 4, maxEdges: 4, maxDepth: 3, maxSteps: 20, timeoutMs: 50 },
    allowedFields: ["territory"],
    rules: [{ id: "acyclic", predicate: "graphAcyclic", params: {} }],
  },
  graph: { schemaId: "rwaix.evidence.graph.v1", graphId: "graph", nodes: [node("a", { capturedAt: NOW })], edges: [] },
  statusSnapshot: { schemaId: "rwaix.status.snapshot.v1", snapshotId: "snapshot", asOf: NOW, entries: [{ subjectRef: "license", status: "ACTIVE" }] },
  terms: { territory: "CN" },
  evaluationTime: NOW,
  startedAtMs: 0,
  nowMs: 1,
};

const policy = (over: Partial<TrustPolicy>): Change => ({ policy: { ...base.policy, ...over } });
const budget = (over: Partial<TrustPolicy["budget"]>): Change => policy({ budget: { ...base.policy.budget, ...over } });
const rule = (predicate: string, params: Record<string, unknown> = {}): Change => policy({ rules: [{ id: "rule", predicate, params }] });
const context = (over: Partial<EvaluationInput["context"]>): Change => ({ context: { ...base.context, ...over } });
const status = (...entries: Entry[]): Change => ({ statusSnapshot: { ...base.statusSnapshot, entries } });
/** `links` are written "from>to". */
const graph = (nodes: Node[], ...links: string[]): Change => ({
  graph: {
    ...base.graph,
    nodes,
    edges: links.map((link, index) => {
      const [from = "", to = ""] = link.split(">");
      return { edgeId: `e${index + 1}`, edgeType: "BASED_ON", from, to };
    }),
  },
});
const captured = (...times: Array<string | undefined>): Change =>
  graph(times.map((capturedAt, index) => node(`n${index + 1}`, capturedAt === undefined ? {} : { capturedAt })));
const issuedBy = (...issuers: Array<string | undefined>): Change =>
  graph(issuers.map((issuer, index) => node(`n${index + 1}`, { nodeType: "CREDENTIAL", ...(issuer === undefined ? {} : { issuer }) })));
const claiming = (...territories: unknown[]): Change =>
  graph(territories.map((territory, index) => node(`n${index + 1}`, { payload: { territory } })));

const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map((id) => node(id)) as [Node, Node, Node, Node, Node];
const hour = rule("evidenceFresh", { maxAgeSeconds: 3600 });
const hourForAll = rule("evidenceFresh", { maxAgeSeconds: 3600, everyNode: true });
const notRevoked = rule("statusNotIn", { forbidden: ["REVOKED", "SUSPENDED", "EXPIRED"] });
const active = { subjectRef: "license", status: "ACTIVE" };
const revoked = { subjectRef: "license", status: "REVOKED" };
const issuers = rule("issuerAllowlist", { issuers: ["issuer-1", "issuer-2"] });
const scope = rule("domainScopeMatch", { fields: ["territory"] });

/** Case name, the outcome this repository intends, and the changed members. The outcome is written by hand. */
const cases: Array<[id: string, intended: string, ...changes: Change[]]> = [
  // Inputs that are refused before any rule runs
  ["clock-reversed", "error SCHEMA_INVALID", { startedAtMs: 2 }],
  ["clock-not-an-integer", "error SCHEMA_INVALID", { nowMs: 1.5 }],
  ["timeout-at-limit", "ALLOW OK", { nowMs: 50 }],
  ["timeout-over-limit", "error TIMEOUT", { nowMs: 51 }],
  ["evaluation-time-impossible-date", "error SCHEMA_INVALID", { evaluationTime: "2026-02-29T00:00:00Z" }],
  ["evaluation-time-with-space", "error SCHEMA_INVALID", { evaluationTime: "2026-10- 1T00:00:00Z" }],
  ["evaluation-time-with-offset", "error SCHEMA_INVALID", { evaluationTime: "2026-10-11T00:00:00+00:00" }],
  ["deadline-impossible-time", "error SCHEMA_INVALID", context({ deadline: "2026-12-01T24:00:00Z" })],
  ["policy-version-mismatch", "error POLICY_DIGEST_MISMATCH", context({ policyVersion: "1.0.1" })],
  ["predicate-unknown", "error UNKNOWN_PREDICATE", rule("runScript")],
  ["predicate-inherited-name", "error UNKNOWN_PREDICATE", rule("toString")],
  ["param-unknown", "error UNKNOWN_FIELD", rule("purposeEquals", { purpose: "content.license.verify", audience: "x" })],
  ["param-missing", "error SCHEMA_INVALID", rule("evidenceFresh")],
  ["param-not-a-string-array", "error SCHEMA_INVALID", rule("actionAllowlist", { actions: ["content.use", 1] })],
  ["payload-without-digest", "error SCHEMA_INVALID", graph([node("a", { payload: { territory: 0.5 } })])],

  // Evidence graph
  ["graph-empty", "ALLOW OK", graph([])],
  ["graph-diamond", "ALLOW OK", graph([a, b, c, d], "a>b", "a>c", "b>d", "c>d")],
  ["graph-depth-at-limit", "ALLOW OK", graph([a, b, c], "a>b", "b>c")],
  ["graph-depth-over-limit", "error DEPTH_EXCEEDED", graph([a, b, c, d], "a>b", "b>c", "c>d")],
  ["graph-nodes-over-limit", "error GRAPH_LIMIT_EXCEEDED", graph([a, b, c, d, e])],
  ["graph-edges-over-limit", "error GRAPH_LIMIT_EXCEEDED", graph([a, b], "a>b", "a>b", "a>b", "a>b", "a>b")],
  ["graph-steps-at-limit", "ALLOW OK", budget({ maxSteps: 12 }), graph([a, b, c], "a>b", "a>b", "b>c", "b>c")],
  ["graph-steps-over-limit", "error TIMEOUT", budget({ maxSteps: 11 }), graph([a, b, c], "a>b", "a>b", "b>c", "b>c")],
  ["graph-duplicate-node", "error SCHEMA_INVALID", graph([a, a])],
  ["graph-dangling-edge", "error SCHEMA_INVALID", graph([a], "a>z")],
  ["graph-cycle", "DENY GRAPH_CYCLE", graph([a, b], "a>b", "b>a")],
  ["graph-self-loop", "DENY GRAPH_CYCLE", graph([a], "a>a")],
  ["graph-within-budget", "ALLOW OK", rule("graphWithinBudget"), graph([a, b, c], "a>b", "b>c")],
  ["graph-cycle-over-depth", "DENY GRAPH_LIMIT_EXCEEDED", rule("graphWithinBudget"), graph([a, b, c, d], "a>b", "b>c", "c>d", "d>a")],

  // evidenceFresh
  ["fresh-at-limit", "ALLOW OK", hour, captured("2026-10-10T23:00:00Z")],
  ["fresh-over-limit", "DENY EVIDENCE_STALE", hour, captured("2026-10-10T22:59:59Z")],
  ["fresh-from-the-future", "DENY EVIDENCE_STALE", hour, captured("2026-10-11T00:00:01Z")],
  ["fresh-one-node-stale", "DENY EVIDENCE_STALE", hour, captured(NOW, "2026-10-09T00:00:00Z")],
  ["fresh-no-timestamp", "INDETERMINATE EVIDENCE_UNAVAILABLE", hour, captured(undefined)],
  ["fresh-bad-timestamp", "error SCHEMA_INVALID", hour, captured("2026-04-31T00:00:00Z")],
  ["fresh-negative-age", "error SCHEMA_INVALID", rule("evidenceFresh", { maxAgeSeconds: -1 })],
  ["fresh-age-as-string", "error SCHEMA_INVALID", rule("evidenceFresh", { maxAgeSeconds: "3600" })],
  ["fresh-undated-node-ignored", "ALLOW OK", hour, captured(NOW, undefined)],
  ["fresh-every-node-dated", "ALLOW OK", hourForAll, captured(NOW, "2026-10-10T23:00:00Z")],
  ["fresh-every-node-one-undated", "INDETERMINATE EVIDENCE_UNAVAILABLE", hourForAll, captured(NOW, undefined)],
  ["fresh-every-node-stale-before-undated", "DENY EVIDENCE_STALE", hourForAll, captured(undefined, "2026-10-09T00:00:00Z")],
  ["fresh-every-node-switched-off", "ALLOW OK", rule("evidenceFresh", { maxAgeSeconds: 3600, everyNode: false }), captured(NOW, undefined)],
  ["fresh-every-node-not-a-boolean", "error SCHEMA_INVALID", rule("evidenceFresh", { maxAgeSeconds: 3600, everyNode: "true" })],
  ["param-optional-of-another-rule", "error UNKNOWN_FIELD", rule("purposeEquals", { purpose: "content.license.verify", everyNode: true })],
  ["fresh-age-as-boolean", "error SCHEMA_INVALID", rule("evidenceFresh", { maxAgeSeconds: true })],
  ["fresh-from-year-zero", "ALLOW OK", rule("evidenceFresh", { maxAgeSeconds: 63_958_896_000 }), captured("0000-01-01T00:00:00Z")],
  ["fresh-from-year-zero-stale", "DENY EVIDENCE_STALE", rule("evidenceFresh", { maxAgeSeconds: 63_958_895_999 }), captured("0000-01-01T00:00:00Z")],

  // statusNotIn
  ["status-active", "ALLOW OK", notRevoked],
  ["status-revoked", "DENY STATUS_REVOKED", notRevoked, status(revoked)],
  ["status-suspended", "DENY STATUS_SUSPENDED", notRevoked, status({ ...active, status: "SUSPENDED" })],
  ["status-expired", "DENY STATUS_EXPIRED", notRevoked, status({ ...active, status: "EXPIRED" })],
  ["status-active-forbidden", "DENY POLICY_NOT_SATISFIED", rule("statusNotIn", { forbidden: ["ACTIVE"] })],
  ["status-revoked-allowed-by-policy", "ALLOW OK", rule("statusNotIn", { forbidden: ["EXPIRED"] }), status(revoked)],
  ["status-active-then-revoked", "DENY STATUS_REVOKED", notRevoked, status(active, revoked)],
  ["status-other-subject-only", "INDETERMINATE STATUS_UNAVAILABLE", notRevoked, status({ ...revoked, subjectRef: "other" })],
  ["status-valid-until-now", "ALLOW OK", notRevoked, status({ ...active, validUntil: NOW })],
  ["status-valid-until-passed", "INDETERMINATE STATUS_UNAVAILABLE", notRevoked, status({ ...active, validUntil: "2026-10-10T23:59:59Z" })],
  ["status-revoked-valid-until-passed", "DENY STATUS_REVOKED", notRevoked, status({ ...revoked, validUntil: "2026-10-10T23:59:59Z" })],

  // issuerAllowlist
  ["issuer-allowed", "ALLOW OK", issuers, issuedBy("issuer-1", "issuer-2")],
  ["issuer-one-not-allowed", "DENY ISSUER_NOT_ALLOWED", issuers, issuedBy("issuer-1", "issuer-3")],
  ["issuer-missing", "DENY ISSUER_NOT_ALLOWED", issuers, issuedBy(undefined)],
  ["issuer-no-credential", "INDETERMINATE MISSING_AUTHORITY", issuers],

  // Terms and context
  ["field-equals", "ALLOW OK", rule("fieldEquals", { field: "territory", equals: "CN" })],
  ["field-differs", "DENY POLICY_NOT_SATISFIED", rule("fieldEquals", { field: "territory", equals: "US" })],
  ["field-missing", "INDETERMINATE MISSING_REQUIRED_FIELD", rule("fieldEquals", { field: "sublicense", equals: "no" })],
  ["field-equals-a-number", "error SCHEMA_INVALID", rule("fieldEquals", { field: "territory", equals: 1 })],
  ["required-present", "ALLOW OK", rule("requiredPresent", { fields: ["territory"] })],
  ["required-empty", "INDETERMINATE MISSING_REQUIRED_FIELD", rule("requiredPresent", { fields: ["territory"] }), { terms: { territory: "" } }],
  ["required-missing", "INDETERMINATE MISSING_REQUIRED_FIELD", rule("requiredPresent", { fields: ["territory", "sublicense"] })],
  ["purpose-matches", "ALLOW OK", rule("purposeEquals", { purpose: "content.license.verify" })],
  ["purpose-differs", "DENY PURPOSE_MISMATCH", rule("purposeEquals", { purpose: "nft.trade.verify" })],
  ["audience-matches", "ALLOW OK", rule("audienceEquals", { audience: "rwaix:licensee" })],
  ["audience-differs", "DENY AUDIENCE_MISMATCH", rule("audienceEquals", { audience: "rwaix:buyer" })],
  ["action-allowed", "ALLOW OK", rule("actionAllowlist", { actions: ["content.read", "content.use"] })],
  ["action-not-allowed", "DENY ACTION_NOT_ALLOWED", rule("actionAllowlist", { actions: ["content.read"] })],
  ["deadline-now", "ALLOW OK", rule("deadlineNotPassed"), context({ deadline: NOW })],
  ["deadline-passed", "DENY DEADLINE_PASSED", rule("deadlineNotPassed"), context({ deadline: "2026-10-10T23:59:59Z" })],

  // domainScopeMatch
  ["scope-matches", "ALLOW OK", scope, claiming("CN", "CN")],
  ["scope-one-node-differs", "DENY DOMAIN_POLICY_SCOPE_MISMATCH", scope, claiming("CN", "US")],
  ["scope-only-a-number", "INDETERMINATE MISSING_REQUIRED_FIELD", scope, claiming(1)],
  ["scope-term-missing", "INDETERMINATE MISSING_REQUIRED_FIELD", scope, claiming("CN"), { terms: {} }],

  // Unknown payload fields and combined results
  ["payload-field-unknown", "DENY UNKNOWN_FIELD", graph([node("a", { payload: { sublicense: "yes" } })])],
  ["payload-field-unknown-ignored", "ALLOW OK", policy({ unknownField: "IGNORE_BEHAVIOR_KEEP_SIGNED" }), graph([node("a", { payload: { sublicense: "yes" } })])],
  ["deny-outranks-indeterminate", "DENY PURPOSE_MISMATCH,AUDIENCE_MISMATCH", policy({
    rules: [
      { id: "issuer", predicate: "issuerAllowlist", params: { issuers: [] } },
      { id: "purpose-1", predicate: "purposeEquals", params: { purpose: "other" } },
      { id: "purpose-2", predicate: "purposeEquals", params: { purpose: "another" } },
      { id: "audience", predicate: "audienceEquals", params: { audience: "other" } },
    ],
  })],
];

export function outcome(input: EvaluationInput) {
  const result = evaluatePolicy(input);
  if (!result.ok) return { error: result.error };
  const { decision, reasonCodes, predicateResults } = result.decision;
  return { decision, reasonCodes, predicateResults };
}

/** Evaluates every case and refuses to write a vector the engine answers differently than intended. */
export function policyCases() {
  return cases.map(([id, intended, ...changes]) => {
    const input: Change = Object.assign({}, ...changes);
    const expect = outcome({ ...base, ...input });
    const got = "error" in expect ? `error ${expect.error}` : `${expect.decision} ${expect.reasonCodes.join()}`;
    if (got !== intended) throw new Error(`${id}: intended ${intended}, the engine answers ${got}`);
    return { id, input, expect };
  });
}
