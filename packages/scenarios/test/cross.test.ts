import assert from "node:assert/strict";
import { test } from "node:test";
import { runCrossScenario } from "../src/cross.js";

test("section 19 chain keeps separate trades, a parent budget, and an open dispute", () => {
  const result = runCrossScenario();
  assert.ok(result.ok, result.ok ? "" : result.detail);
  assert.deepEqual(result.feeSplit.map(({ obligationId, assetId, amount }) => `${obligationId} ${amount} ${assetId}`), [
    "obl-license 50 USD_TEST",
    "obl-license-fee 5 RWAIX_TEST",
    "obl-compute 40 USD_TEST",
    "obl-compute-fee 5 RWAIX_TEST",
    "obl-net 0 RWAIX_TEST",
    "obl-net-fee 5 RWAIX_TEST",
  ]);
});
