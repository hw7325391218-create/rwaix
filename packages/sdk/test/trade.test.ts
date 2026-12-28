import assert from "node:assert/strict";
import { test } from "node:test";
import { NetworkLedger } from "@rwaix/economics";
import { ManualClock, digestPrefixed, schemaDigest } from "@rwaix/protocol";
import { TradeBook, type TradeEnvelope, type TradeEvent } from "../src/trade.js";

const NOW = "2026-10-11T00:00:00Z";

function book() {
  const network = new NetworkLedger();
  return { network, trades: new TradeBook(new ManualClock(NOW), network) };
}

function envelope(tradeId: string, obligationIds: string[]): TradeEnvelope {
  return {
    schemaId: "rwaix.trade.envelope.v1", protocolVersion: "rwaix-0.1.0", profileId: "test.profile", profileVersion: "1.0.0",
    schemaDigest: schemaDigest("rwaix.trade.envelope.v1"), tradeId, termsDigest: digestPrefixed({}),
    parties: [
      { partyId: "customer", role: "CUSTOMER", authorityRef: "auth" },
      { partyId: "provider", role: "PROVIDER", authorityRef: "auth" },
    ],
    objects: [],
    obligations: obligationIds.map((obligationId) => ({ obligationId, kind: "SERVICE", amount: "10", assetId: "USD_TEST", decimals: 2, rounding: "EXACT_INTEGER" })),
    timeTerms: { effectiveAt: NOW }, paymentTerms: { trigger: "ACCEPTANCE" },
  };
}

function event(over: Partial<TradeEvent>): TradeEvent {
  return {
    schemaId: "rwaix.trade.event.v1", eventId: "e1", tradeId: "t1", obligationApplicable: false, eventType: "VERIFIED", actor: "provider",
    authorityRef: "auth", streamId: "s1", sourceId: "src", prevEventDigest: "genesis", sequence: "1", causalRefs: [],
    effectiveAt: NOW, evidenceRefs: [], signingDomain: "rwaix.signing.v1", ...over,
  };
}

const recorded = (item: TradeEvent) => digestPrefixed({ ...item, recordedAt: NOW });
const error = (code: string) => ({ name: "ProtocolError", code });

test("a trade that cannot open leaves no obligations behind", () => {
  const { network, trades } = book();
  trades.open(envelope("t1", ["o1"]));
  assert.throws(() => trades.open(envelope("t2", ["o2", "o1"])), error("STATE_CONFLICT"));
  assert.throws(() => trades.open(envelope("t2", ["o2", "o2"])), error("STATE_CONFLICT"));
  assert.deepEqual([...network.obligations.keys()], ["o1"]);
  assert.deepEqual(trades.open(envelope("t2", ["o2", "o3"])).obligations, ["o2", "o3"]);
});

test("only the provider delivers, and only for the trade's own obligations", () => {
  const { trades } = book();
  trades.open(envelope("t1", ["o1", "o2"]));
  trades.open(envelope("t2", ["other"]));
  const delivery = (over: Partial<TradeEvent>) => event({ eventType: "DELIVERED", obligationApplicable: true, obligationId: "o1", quantity: "1", ...over });
  for (const actor of ["customer", "stranger"]) assert.throws(() => trades.submit(delivery({ actor }), actor), error("UNAUTHORIZED"));
  assert.throws(() => trades.submit(delivery({ obligationId: "other" }), "provider"), error("NOT_FOUND"));
  assert.throws(() => trades.submit(delivery({ quantity: "0" }), "provider"), error("SCHEMA_INVALID"));
  assert.deepEqual(trades.view("t1").delivered, {});

  const accept = (obligationId: string, portionId: string, quantity: string) => trades.accept({
    acceptanceId: `a-${portionId}`, tradeId: "t1", obligationId, portionId, objectVersion: "1", quantity, unit: "job",
    acceptor: "customer", authorityRef: "auth", acceptedAt: NOW,
  }, "customer");
  assert.throws(() => accept("o1", "p0", "0"), error("STATE_CONFLICT"));
  assert.equal(trades.view("t1").fulfillment, "NONE");
  trades.submit(delivery({}), "provider");
  accept("o1", "p1", "1");
  assert.equal(trades.view("t1").fulfillment, "FULFILLED");
  trades.submit(delivery({ eventId: "e2", streamId: "s2", obligationId: "o2" }), "provider");
  assert.equal(trades.view("t1").fulfillment, "PARTIAL");
  accept("o2", "p2", "1");
  assert.equal(trades.view("t1").fulfillment, "FULFILLED");
});

test("only a party opens a dispute", () => {
  const { trades } = book();
  trades.open(envelope("t1", ["o1"]));
  const dispute = { disputeId: "d1", tradeId: "t1", obligationId: "o1", affectedAmount: "1", assetId: "USD_TEST", status: "OPEN" as const, evidenceDeadline: NOW };
  assert.throws(() => trades.dispute({ ...dispute, claimant: "stranger" }, "stranger"), error("UNAUTHORIZED"));
  assert.equal(trades.view("t1").dispute, "NONE");
  trades.dispute({ ...dispute, claimant: "provider" }, "provider");
  assert.equal(trades.view("t1").dispute, "OPEN");
});

test("held events keep their place, are bounded, and do not fail the event before them", () => {
  const { trades } = book();
  trades.open(envelope("t1", ["o1"]));
  const first = event({});
  const second = event({ eventId: "e2", sequence: "2", prevEventDigest: recorded(first) });
  assert.equal(trades.submit(second, "provider").status, "HELD_FOR_RECONCILE");
  assert.equal(trades.submit({ ...second, recordedAt: NOW }, "provider").status, "HELD_FOR_RECONCILE");
  assert.throws(() => trades.submit({ ...second, eventId: "intruder", actor: "stranger" }, "stranger"), error("STATE_CONFLICT"));
  assert.throws(() => trades.submit({ ...second, eventId: "far", sequence: "1000" }, "provider"), error("STATE_CONFLICT"));
  const broken = event({ eventId: "e3", sequence: "3", prevEventDigest: "genesis" });
  trades.submit(broken, "provider");
  assert.equal(trades.submit(first, "provider").status, "APPLIED");
  assert.equal(trades.submit(second, "provider").status, "APPLIED");
  assert.throws(() => trades.submit(broken, "provider"), error("STATE_CONFLICT"));
  assert.equal(trades.submit({ ...broken, prevEventDigest: recorded(second) }, "provider").status, "APPLIED");
});

test("a reorg notice can be retried like any other event", () => {
  const { trades } = book();
  trades.open(envelope("t1", ["o1"]));
  const notice = event({ eventType: "REORGED" });
  const applied = trades.submit(notice, "provider");
  assert.deepEqual(trades.submit(notice, "provider"), applied);
});

test("a stream that is named after a signer takes events of that signer only", () => {
  const { trades } = book();
  trades.open(envelope("t1", ["o1"]));
  const mine = `p256:02${"a".repeat(64)}`;
  const theirs = `p256:02${"b".repeat(64)}`;
  const streamId = `${mine}:deliveries`;
  for (const sequence of ["1", "2"]) {
    assert.throws(() => trades.submit(event({ eventId: "grab", actor: theirs, streamId, sequence }), theirs), error("UNAUTHORIZED"));
  }
  assert.equal(trades.submit(event({ actor: mine, streamId }), mine).status, "APPLIED");

  // Parties can still share any other stream.
  const first = event({ eventId: "s1", actor: theirs, streamId: "shared" });
  trades.submit(first, theirs);
  const second = event({ eventId: "s2", actor: mine, streamId: "shared", sequence: "2", prevEventDigest: recorded(first) });
  assert.equal(trades.submit(second, mine).status, "APPLIED");
});
