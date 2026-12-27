import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { EvaluationInput } from "@rwaix/policy-engine";
import { base, outcome, policyCases } from "../../../scripts/policy-cases.js";

function read(name: string) {
  return JSON.parse(readFileSync(new URL(`../../../verifiers/vectors/${name}`, import.meta.url), "utf8"));
}

test("the engine reproduces the committed policy vectors", () => {
  const { policies } = read("kernel.json") as { policies: Array<{ id: string; input: EvaluationInput; expect: unknown }> };
  assert.equal(policies.length, 5);
  for (const { id, input, expect } of policies) assert.deepEqual(outcome(input), expect, id);
  // policyCases() also compares every answer with the outcome written by hand beside the case.
  assert.deepEqual(read("policy-rules.json"), { base, cases: policyCases() });
});
