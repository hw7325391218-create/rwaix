import { ManualClock, digestPrefixed, keyFromSeed, signRequest, type ActionName, type P256Key } from "@rwaix/protocol";
import { ReferenceService, type ServiceOptions } from "@rwaix/sdk";

export const NOW = "2026-10-11T00:00:00Z";

const names = ["verifier", "provider", "customer", "issuer", "executor", "resolver", "admin", "registrar", "stranger"] as const;
export const keys = Object.fromEntries(names.map((name) => [name, keyFromSeed(`world-${name}`)])) as Record<(typeof names)[number], P256Key>;

/** A service with one object of the provider, "obj", that is bound to the active subject "subject". */
export function world(options: Partial<ServiceOptions> = {}) {
  const clock = new ManualClock(NOW);
  const service = new ReferenceService({
    clock,
    verifier: keys.verifier,
    grants: [
      { signer: keys.executor.publicRef, role: "EXECUTOR" },
      { signer: keys.resolver.publicRef, role: "OUTCOME_RESOLVER" },
      { signer: keys.admin.publicRef, role: "STATUS_ADMIN" },
      { signer: keys.registrar.publicRef, role: "REGISTRAR" },
    ],
    ...options,
  });
  let count = 0;
  /** Sends a signed request. The answer is its value, or the error code. */
  const ask = (key: P256Key, action: ActionName, body: Record<string, unknown>, target = service): any => {
    count += 1;
    const id = String(count).padStart(8, "0");
    const request = { schemaId: `rwaix.request.${action}.v1`, protocolVersion: "rwaix-0.1.0", idempotencyKey: `idem-${id}`, ...body };
    const result = target[action](signRequest(key, action, request, { nonce: `nonce-${id}`, deadline: "2027-01-01T00:00:00Z" }));
    return result.ok ? result.value : result.error;
  };
  const digest = digestPrefixed({ world: true });
  const register = (key: P256Key, objectId: string, controller = key.publicRef) =>
    ask(key, "registerObject", { objectId, objectType: "SERVICE_COMMITMENT", controller, lifecyclePolicy: "NON_TRANSFERABLE", metadataDigest: digest });
  const setStatus = (subjectRef: string, status: string) => ask(keys.admin, "setStatus", { subjectRef, status });
  register(keys.provider, "obj");
  ask(keys.provider, "publishVersion", { objectId: "obj", bindingVersion: "1", contentDigest: digest, metadataDigest: digest, subjectBinding: "subject" });
  setStatus("subject", "ACTIVE");
  return { clock, service, ask, register, setStatus };
}

/** An evaluation of "obj" that is ALLOW without any evidence. The arguments replace top-level members. */
export function evaluation(over: Record<string, unknown> = {}) {
  return {
    context: {
      schemaId: "rwaix.context.v1", protocolVersion: "rwaix-0.1.0", audience: "rwaix:customer", purpose: "delivery.verify", objectRef: { objectId: "obj", bindingVersion: "1" },
      requestedAction: "deliver", domain: "compute", subjectRef: "subject", challengeNonce: "challenge-1", deadline: "2026-10-12T00:00:00Z", policyVersion: "1.0.0",
    },
    policy: policy({ id: "acyclic", predicate: "graphAcyclic", params: {} }),
    graph: { schemaId: "rwaix.evidence.graph.v1", graphId: "graph", nodes: [] as unknown[], edges: [] },
    statusSnapshot: snapshot("ACTIVE"),
    terms: {} as Record<string, string>,
    evaluationTime: NOW,
    startedAtMs: 0,
    nowMs: 1,
    ...over,
  };
}

export function policy(...rules: Array<{ id: string; predicate: string; params: Record<string, unknown> }>) {
  return {
    schemaId: "rwaix.policy.v1", policyId: "policy", version: "1.0.0", unknownField: "REJECT",
    budget: { maxNodes: 8, maxEdges: 8, maxDepth: 4, maxSteps: 100, timeoutMs: 50 }, allowedFields: ["territory", "result"], rules,
  };
}

export function snapshot(status: string, subjectRef = "subject", asOf = NOW) {
  return { schemaId: "rwaix.status.snapshot.v1", snapshotId: "snapshot", asOf, entries: [{ subjectRef, status }] };
}
