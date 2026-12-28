import assert from "node:assert/strict";
import { test } from "node:test";
import { NetworkLedger } from "@rwaix/economics";
import { ProtocolError } from "@rwaix/protocol";

const TOKEN = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";

function ledger(): NetworkLedger {
  const book = new NetworkLedger();
  book.registerAsset({ assetId: "RWAIX_TEST", chainId: "31337", contractAddress: TOKEN, decimals: 18, kind: "NETWORK_FEE" });
  book.registerAsset({ assetId: "USD_TEST", chainId: "0", contractAddress: "0x0000000000000000000000000000000000000001", decimals: 2, kind: "FIAT_TEST" });
  book.openObligation({ obligationId: "fee-1", tradeId: "t1", kind: "NETWORK_FEE", assetId: "RWAIX_TEST", approved: 100n, authorized: true });
  book.openObligation({ obligationId: "rights-1", tradeId: "t1", kind: "RIGHTS_DISTRIBUTION", assetId: "USD_TEST", approved: 100n, authorized: true });
  return book;
}

function quote(over: Partial<{ decimals: number; contractAddress: string; expiry: string; maxDebit: bigint; settledAmount: bigint; obligationId: string; obligationKind: "NETWORK_FEE" | "SERVICE" }> = {}) {
  return {
    quoteId: "q1",
    assetId: "RWAIX_TEST",
    chainId: "31337",
    contractAddress: over.contractAddress ?? TOKEN,
    decimals: over.decimals ?? 18,
    maxDebit: over.maxDebit ?? 100n,
    settledAmount: over.settledAmount ?? 80n,
    expiry: over.expiry ?? "2026-10-12T00:00:00Z",
    obligationId: over.obligationId ?? "fee-1",
    obligationKind: over.obligationKind ?? "NETWORK_FEE",
  };
}

test("section 22 fee/right mismatch, wrong contract, wrong decimals", () => {
  const book = ledger();
  assert.throws(() => book.reserve({ obligationId: "rights-1", paymentAttemptId: "a", assetId: "USD_TEST", amount: 1n }), (error: unknown) => error instanceof ProtocolError && error.code === "FEE_RIGHT_MISMATCH");
  assert.throws(() => book.acceptQuote(quote({ contractAddress: OTHER }), "2026-10-11T00:00:00Z"), (error: unknown) => error instanceof ProtocolError && error.code === "ASSET_MISMATCH");
  assert.throws(() => book.acceptQuote(quote({ decimals: 6 }), "2026-10-11T00:00:00Z"), (error: unknown) => error instanceof ProtocolError && error.code === "DECIMALS_MISMATCH");
});

test("section 22 expired quote, price jump, and no historical rewrite", () => {
  const book = ledger();
  assert.throws(() => book.acceptQuote(quote({ expiry: "2026-10-10T00:00:00Z" }), "2026-10-11T00:00:00Z"), (error: unknown) => error instanceof ProtocolError && error.code === "QUOTE_EXPIRED");
  book.acceptQuote(quote(), "2026-10-11T00:00:00Z");
  assert.throws(() => book.reserveQuote("q1", "a1", 150n, "2026-10-11T00:00:00Z"), (error: unknown) => error instanceof ProtocolError && error.code === "PRICE_DEVIATION");
  assert.equal(book.quotes.get("q1")?.consumed, 0n);
  book.reserveQuote("q1", "a1", 90n, "2026-10-11T00:00:00Z");
  assert.equal(book.quotes.get("q1")?.consumed, 80n);
  assert.throws(() => book.rewriteConsumed(), (error: unknown) => error instanceof ProtocolError && error.code === "PRICE_DEVIATION");
  assert.equal(book.quotes.get("q1")?.consumed, 80n);
});

test("section 22 concurrent overspend and unknown payment", () => {
  const book = ledger();
  book.reserve({ obligationId: "fee-1", paymentAttemptId: "a1", assetId: "RWAIX_TEST", amount: 60n });
  assert.throws(() => book.reserve({ obligationId: "fee-1", paymentAttemptId: "a2", assetId: "RWAIX_TEST", amount: 50n }), (error: unknown) => error instanceof ProtocolError && error.code === "OVERSPEND");
  assert.equal(book.coverage("fee-1"), 60n);
  book.markUnknown("a1");
  assert.throws(() => book.reserve({ obligationId: "fee-1", paymentAttemptId: "a3", assetId: "USD_TEST", amount: 1n }), (error: unknown) => error instanceof ProtocolError && error.code === "OUTCOME_UNKNOWN");
  assert.throws(() => book.confirmFailed("a1"), (error: unknown) => error instanceof ProtocolError && error.code === "OUTCOME_UNKNOWN");
  assert.equal(book.coverage("fee-1"), 60n);
  book.confirmExecution("a1");
  assert.equal(book.coverage("fee-1"), 60n);
});

test("section 22 duplicate reward, unauthorized slash, bridge double supply", () => {
  const book = ledger();
  book.setBudget("2026-10", 100n);
  book.submitReward({
    claimId: "c1",
    serviceId: "job-1",
    provider: "provider-1",
    budgetPeriod: "2026-10",
    amount: 40n,
    assetId: "RWAIX_TEST",
    source: "APPROVED_SUBSIDY",
  });
  assert.throws(() => book.submitReward({
    claimId: "c2",
    serviceId: "job-1",
    provider: "provider-1",
    budgetPeriod: "2026-10",
    amount: 40n,
    assetId: "RWAIX_TEST",
    source: "APPROVED_SUBSIDY",
  }), (error: unknown) => error instanceof ProtocolError && error.code === "DUPLICATE_REWARD");
  book.claimReward("c1");
  assert.throws(() => book.claimReward("c1"), (error: unknown) => error instanceof ProtocolError && error.code === "DUPLICATE_REWARD");
  assert.equal(book.budgets.get("2026-10")?.allocated, 40n);

  book.lockBond({ bondId: "b1", subject: "node-1", assetId: "RWAIX_TEST", lockedAmount: 10n, state: "PROPOSED" });
  assert.throws(() => book.slashBond("b1", "BOND_RELEASE"), (error: unknown) => error instanceof ProtocolError && error.code === "UNAUTHORIZED_SLASH");
  assert.equal(book.bonds.get("b1")?.state, "LOCKED");
  book.slashBond("b1", "SLASHER");
  assert.equal(book.bonds.get("b1")?.state, "SLASHED");

  book.setSupplyCap(1000n);
  book.mintNative(1000n);
  book.lockForBridge("lock-1", 100n);
  book.bridgeMint("msg-1", "lock-1", 100n);
  assert.throws(() => book.bridgeMint("msg-1", "lock-1", 100n), (error: unknown) => error instanceof ProtocolError && error.code === "BRIDGE_DOUBLE_SUPPLY");
  assert.throws(() => book.bridgeMint("msg-2", "lock-1", 100n), (error: unknown) => error instanceof ProtocolError && error.code === "BRIDGE_DOUBLE_SUPPLY");
  assert.equal(book.circulating, 1000n);
  assert.equal(book.economicOutstanding(), 1000n);
});

test("reward allocation rejects negative amounts and reused claim IDs before changing balances", () => {
  const book = ledger();
  const invalid = (error: unknown) => error instanceof ProtocolError && error.code === "SCHEMA_INVALID";
  const claim = {
    claimId: "c1", serviceId: "job-1", provider: "provider-1", budgetPeriod: "2026-10",
    amount: 10n, assetId: "RWAIX_TEST", source: "APPROVED_SUBSIDY" as const,
  };
  assert.throws(() => book.setBudget(claim.budgetPeriod, -1n), invalid);
  assert.equal(book.budgets.size, 0);
  book.setBudget(claim.budgetPeriod, 0n);
  assert.throws(() => book.submitReward({ ...claim, amount: -1n }), invalid);
  book.submitReward({ ...claim, amount: 0n });
  book.claimReward(claim.claimId);
  book.setBudget(claim.budgetPeriod, 10n);
  assert.throws(() => book.submitReward({ ...claim, serviceId: "job-2" }),
    (error: unknown) => error instanceof ProtocolError && error.code === "DUPLICATE_REWARD");
  assert.equal(book.rewards.get(claim.claimId)?.state, "CLAIMED");
  assert.equal(book.budgets.get(claim.budgetPeriod)?.allocated, 0n);
  book.submitReward({ ...claim, claimId: "c2", serviceId: "job-2" });
  assert.equal(book.budgets.get(claim.budgetPeriod)?.allocated, 10n);
});

test("native mint and bridge lock reject negative amounts without changing supply", () => {
  const book = ledger();
  const invalid = (error: unknown) => error instanceof ProtocolError && error.code === "SCHEMA_INVALID";
  book.setSupplyCap(10n);
  book.mintNative(10n);
  assert.throws(() => book.mintNative(-1n), invalid);
  assert.throws(() => book.lockForBridge("lock-1", -1n), invalid);
  book.mintNative(0n);
  book.lockForBridge("lock-1", 0n);
  assert.equal(book.circulating, 10n);
  assert.equal(book.economicOutstanding(), 10n);
});

test("a settled payment cannot return to an earlier state or release its coverage", () => {
  const book = ledger();
  const conflict = { name: "ProtocolError", code: "STATE_CONFLICT" };
  book.reserve({ obligationId: "fee-1", paymentAttemptId: "a1", assetId: "RWAIX_TEST", amount: 60n });
  book.confirmExecution("a1");
  assert.throws(() => book.confirmFailed("a1"), conflict);
  book.attribute("a1");
  assert.throws(() => book.markUnknown("a1"), conflict);
  book.discharge("a1");
  book.confirmExecution("a1");
  assert.throws(() => book.confirmFailed("a1"), conflict);
  assert.throws(() => book.markUnknown("a1"), conflict);
  const attempt = book.attempts.get("a1");
  assert.deepEqual([attempt?.outcome, attempt?.fundsReceiptState, attempt?.dischargeState], ["CONFIRMED_EXECUTION", "ATTRIBUTED", "DISCHARGED"]);
  assert.equal(book.coverage("fee-1"), 60n);
});

test("obligations, quotes and bonds reject negative amounts and open together or not at all", () => {
  const book = ledger();
  const invalid = { name: "ProtocolError", code: "SCHEMA_INVALID" };
  const account = { tradeId: "t2", kind: "SERVICE" as const, assetId: "USD_TEST", approved: 1n, authorized: true };
  assert.throws(() => book.openObligation({ ...account, obligationId: "o-1", approved: -1n }), invalid);
  for (const last of ["fee-1", "o-1"]) {
    assert.throws(() => book.openObligations([{ ...account, obligationId: "o-1" }, { ...account, obligationId: last }]), { name: "ProtocolError", code: "STATE_CONFLICT" });
    assert.equal(book.obligations.has("o-1"), false);
  }
  assert.throws(() => book.acceptQuote(quote({ settledAmount: -1n }), "2026-10-11T00:00:00Z"), invalid);
  assert.throws(() => book.acceptQuote(quote({ expiry: "never" }), "2026-10-11T00:00:00Z"), invalid);
  book.acceptQuote(quote(), "2026-10-11T00:00:00Z");
  assert.throws(() => book.reserveQuote("q1", "a1", -1n, "2026-10-11T00:00:00Z"), invalid);
  assert.throws(() => book.lockBond({ bondId: "b1", subject: "node-1", assetId: "RWAIX_TEST", lockedAmount: -5n, state: "PROPOSED" }), invalid);
  assert.deepEqual([book.attempts.size, book.bonds.size], [0, 0]);
});

test("an unknown payment is resolved by its own role, and only then stops blocking its obligation", () => {
  const book = ledger();
  const reserve = (paymentAttemptId: string, amount: bigint) => book.reserve({ obligationId: "fee-1", paymentAttemptId, assetId: "RWAIX_TEST", amount });
  const refused = (code: string) => ({ name: "ProtocolError", code });
  reserve("a1", 40n);
  reserve("a2", 30n);
  assert.throws(() => book.resolveUnknown("a1", "FAILED_CONFIRMED", "OUTCOME_RESOLVER"), refused("STATE_CONFLICT"));
  book.markUnknown("a1");
  book.markUnknown("a2");
  assert.throws(() => book.resolveUnknown("a1", "FAILED_CONFIRMED", "TREASURY"), refused("UNAUTHORIZED"));
  assert.equal(book.coverage("fee-1"), 70n);

  const failed = book.resolveUnknown("a1", "FAILED_CONFIRMED", "OUTCOME_RESOLVER");
  assert.deepEqual([failed.outcome, failed.instructionState, failed.fundsReceiptState], ["FAILED_CONFIRMED", "FAILED_CONFIRMED", "NONE"]);
  assert.equal(book.coverage("fee-1"), 30n);
  assert.throws(() => reserve("a3", 1n), refused("OUTCOME_UNKNOWN"));
  assert.throws(() => book.resolveUnknown("a1", "CONFIRMED_EXECUTION", "OUTCOME_RESOLVER"), refused("STATE_CONFLICT"));

  book.resolveUnknown("a2", "CONFIRMED_EXECUTION", "OUTCOME_RESOLVER");
  // Marked as unknown again, a payment that was made could be resolved as failed.
  assert.throws(() => book.markUnknown("a2"), refused("STATE_CONFLICT"));
  assert.equal(book.coverage("fee-1"), 30n);
  assert.throws(() => reserve("a3", 71n), refused("OVERSPEND"));
  reserve("a3", 70n);
  book.attribute("a2");
  assert.equal(book.discharge("a2").dischargeState, "DISCHARGED");
});

test("attempts that share a quote stay within it, and only a certain failure gives its amount back", () => {
  const book = ledger();
  const now = "2026-10-11T00:00:00Z";
  const refused = (code: string) => ({ name: "ProtocolError", code });
  book.acceptQuote(quote({ settledAmount: 30n, maxDebit: 70n }), now);
  const used = (from = book) => from.quotes.get("q1")?.consumed;
  book.reserveQuote("q1", "a1", 30n, now);
  book.reserveQuote("q1", "a2", 30n, now);
  assert.throws(() => book.reserveQuote("q1", "a3", 30n, now), refused("OVERSPEND"));
  // A quote that is used up does not hide a better reason.
  assert.throws(() => book.reserveQuote("q1", "a2", 30n, now), refused("DUPLICATE_ATTEMPT"));
  assert.equal(used(), 60n);
  assert.equal(book.attempts.has("a3"), false);

  for (let i = 0; i < 3; i += 1) book.confirmFailed("a1");
  assert.equal(used(), 30n);
  book.reserveQuote("q1", "a3", 30n, now);
  book.markUnknown("a2");
  book.markUnknown("a3");
  assert.throws(() => book.reserveQuote("q1", "a4", 30n, now), refused("OUTCOME_UNKNOWN"));
  assert.equal(used(), 60n);
  book.resolveUnknown("a2", "CONFIRMED_EXECUTION", "OUTCOME_RESOLVER");
  assert.equal(used(), 60n);

  // Snapshots of earlier versions still count failed attempts.
  const snapshot = structuredClone(book.toJSON());
  snapshot.quotes[0]!.consumed = "90";
  const copy = new NetworkLedger();
  copy.loadJSON(snapshot);
  assert.equal(used(copy), 60n);
  copy.resolveUnknown("a3", "FAILED_CONFIRMED", "OUTCOME_RESOLVER");
  assert.equal(used(copy), 30n);
  assert.equal(copy.coverage("fee-1"), 30n);

  // An attempt that names the quote itself counts as well.
  const reserve = (paymentAttemptId: string, amount: bigint) => copy.reserve({ obligationId: "fee-1", paymentAttemptId, assetId: "RWAIX_TEST", amount, quoteId: "q1" });
  assert.throws(() => reserve("a5", 41n), refused("OVERSPEND"));
  reserve("a5", 40n);
  assert.equal(used(copy), 70n);
  copy.confirmFailed("a5");
  assert.equal(used(copy), 30n);

  // One that names no quote leaves all of them alone, whatever their ID is.
  copy.acceptQuote({ ...quote(), quoteId: "" }, now);
  copy.reserve({ obligationId: "fee-1", paymentAttemptId: "a6", assetId: "RWAIX_TEST", amount: 10n });
  assert.deepEqual([copy.quotes.get("")?.consumed, used(copy)], [0n, 30n]);

  // An attempt can name a quote before it is accepted. Its failure must not free more than it used.
  for (const paymentAttemptId of ["a7", "a8"]) copy.reserve({ obligationId: "fee-1", paymentAttemptId, assetId: "RWAIX_TEST", amount: 10n, quoteId: "q2" });
  copy.confirmFailed("a8");
  copy.acceptQuote({ ...quote({ settledAmount: 5n, maxDebit: 10n }), quoteId: "q2" }, now);
  assert.equal(copy.quotes.get("q2")?.consumed, 10n);
  copy.confirmFailed("a7");
  assert.equal(copy.quotes.get("q2")?.consumed, 0n);
});

test("a proposed reward needs an approver before it uses the budget or can be claimed", () => {
  const book = ledger();
  const refused = (code: string) => ({ name: "ProtocolError", code });
  const claim = (claimId: string, amount: bigint, serviceId = "job-1") => ({
    claimId, serviceId, provider: "provider-1", budgetPeriod: "2026-10", amount, assetId: "RWAIX_TEST", source: "EARNED_FEE" as const,
  });
  book.setBudget("2026-10", 100n);
  const allocated = () => book.budgets.get("2026-10")?.allocated;
  assert.equal(book.proposeReward(claim("c1", 60n)).state, "SUBMITTED");
  assert.throws(() => book.proposeReward(claim("c1", 60n)), refused("DUPLICATE_REWARD"));
  assert.throws(() => book.claimReward("c1"), refused("STATE_CONFLICT"));
  assert.throws(() => book.approveReward("c1", "TREASURY"), refused("UNAUTHORIZED"));
  assert.equal(allocated(), 0n);

  assert.equal(book.approveReward("c1", "REWARD_APPROVER").state, "APPROVED");
  assert.throws(() => book.approveReward("c1", "REWARD_APPROVER"), refused("STATE_CONFLICT"));
  assert.equal(allocated(), 60n);
  assert.throws(() => book.claimReward("c1", "someone-else"), refused("UNAUTHORIZED"));
  assert.equal(book.claimReward("c1", "provider-1").state, "CLAIMED");

  // Several people may propose the same service or more than the budget holds. Approval decides.
  book.proposeReward(claim("c2", 10n));
  assert.throws(() => book.approveReward("c2", "REWARD_APPROVER"), refused("DUPLICATE_REWARD"));
  book.proposeReward(claim("c3", 41n, "job-2"));
  assert.throws(() => book.approveReward("c3", "REWARD_APPROVER"), refused("OVERSPEND"));
  assert.throws(() => book.rejectReward("c3", "TREASURY"), refused("UNAUTHORIZED"));
  assert.equal(book.rejectReward("c3", "REWARD_APPROVER").state, "REJECTED");
  assert.throws(() => book.approveReward("c3", "REWARD_APPROVER"), refused("STATE_CONFLICT"));
  assert.equal(allocated(), 60n);
});
