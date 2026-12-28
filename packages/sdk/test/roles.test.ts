import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluation, keys, world } from "./world.js";

test("only the resolver reports an unknown payment as failed, and its obligation can then be paid again", () => {
  const { service, ask } = world();
  service.network.openObligation({ obligationId: "obl", tradeId: "t", kind: "SERVICE", assetId: "USD_TEST", approved: 100n, authorized: true });
  ask(keys.customer, "agent", {
    op: "OPEN",
    grant: { grantId: "grant", agent: "agent", tools: ["pay"], payees: [keys.provider.publicRef], assets: ["USD_TEST"], cap: "250", expiry: "2026-12-01T00:00:00Z" },
  });
  const { receiptId } = ask(keys.customer, "evaluatePolicy", evaluation()).receipt;
  const state = (answer: any) => (typeof answer === "string" ? answer : answer.state);
  const prepare = (intentId: string) => state(ask(keys.executor, "prepareIntent", {
    intentId, receiptId, action: "pay", payer: keys.customer.publicRef, payee: keys.provider.publicRef, assetId: "USD_TEST", amount: "100",
    obligationId: "obl", intentNonce: `nonce-${intentId}`, intentDeadline: "2026-10-12T00:00:00Z", maxStalenessSeconds: "3600", agentGrantId: "grant", agentTool: "pay",
  }));
  const report = (name: "executor" | "resolver" | "stranger", intentId: string, mode: string) =>
    state(ask(keys[name], "executeIntent", { intentId, mode, inclusion: "FINAL" }));
  const covered = () => [service.network.coverage("obl"), service.budgets.used("grant")];

  assert.equal(prepare("intent-1"), "PREPARED");
  assert.equal(report("resolver", "intent-1", "FAIL_CONFIRMED"), "UNAUTHORIZED");
  assert.equal(report("resolver", "intent-9", "FAIL_CONFIRMED"), "UNAUTHORIZED");
  assert.equal(report("executor", "intent-1", "TIMEOUT"), "OUTCOME_UNKNOWN");
  assert.equal(report("executor", "intent-1", "FAIL_CONFIRMED"), "OUTCOME_UNKNOWN");
  assert.equal(report("stranger", "intent-1", "FAIL_CONFIRMED"), "UNAUTHORIZED");
  assert.equal(prepare("intent-2"), "OUTCOME_UNKNOWN");
  assert.deepEqual(covered(), [100n, 100n]);

  assert.equal(report("resolver", "intent-1", "FAIL_CONFIRMED"), "FAILED_CONFIRMED");
  assert.deepEqual(covered(), [0n, 0n]);
  assert.equal(report("resolver", "intent-1", "CONFIRM"), "UNAUTHORIZED");

  assert.equal(prepare("intent-3"), "PREPARED");
  assert.equal(report("executor", "intent-3", "TIMEOUT"), "OUTCOME_UNKNOWN");
  assert.equal(report("resolver", "intent-3", "CONFIRM"), "EXECUTED");
  assert.deepEqual(covered(), [100n, 100n]);
  assert.equal(prepare("intent-4"), "OVERSPEND");
});

test("an object ID that starts with a signer reference belongs to that signer", () => {
  const { register } = world();
  const { provider, registrar, stranger } = keys;
  const own = `${provider.publicRef}:render-1`;
  assert.equal(register(stranger, own), "UNAUTHORIZED");
  assert.equal(register(registrar, own, stranger.publicRef), "UNAUTHORIZED");
  assert.equal(register(stranger, provider.publicRef), "UNAUTHORIZED");
  assert.equal(register(registrar, own, provider.publicRef).controller, provider.publicRef);
  assert.equal(register(provider, own), "STATE_CONFLICT");
  assert.equal(register(provider, `${provider.publicRef}:render-2`).objectId, `${provider.publicRef}:render-2`);

  // Every other ID goes to whoever registers it first, as before.
  assert.equal(register(stranger, "render-1").controller, stranger.publicRef);
  assert.equal(register(provider, "render-1"), "STATE_CONFLICT");
  assert.equal(register(stranger, "p256:short").controller, stranger.publicRef);
});
