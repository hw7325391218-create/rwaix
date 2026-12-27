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
