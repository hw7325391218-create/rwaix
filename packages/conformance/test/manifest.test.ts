import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { digestPrefixed, validateBySchemaId } from "@rwaix/protocol";
import { buildManifest, checkSchemaFreeze, refuseMustWaiver } from "../src/execute.js";

test("schema freeze detects missing, changed and unexpected JSON files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rwaix-freeze-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const schema = join(dir, "example.json");
  writeFileSync(join(dir, "freeze.json"), JSON.stringify({ files: { "example.json": digestPrefixed({}) } }));
  assert.throws(() => checkSchemaFreeze(dir), /missing frozen file example\.json/);
  writeFileSync(schema, "{}");
  assert.doesNotThrow(() => checkSchemaFreeze(dir));
  writeFileSync(schema, '{"type":"string"}');
  assert.throws(() => checkSchemaFreeze(dir), /freeze drift example\.json/);
  writeFileSync(schema, "{}");
  writeFileSync(join(dir, "extra.json"), "{}");
  assert.throws(() => checkSchemaFreeze(dir), /unexpected schema file extra\.json/);
});

test("conformance manifest marks unfinished modules 未评测 and validates", async () => {
  const manifest = await buildManifest({ includeForge: false });
  validateBySchemaId("rwaix.conformance.v1", manifest);
  assert.equal(manifest.results.every((item) => item.strength !== "MUST" || item.result === "pass"), true);
  const unfinished = manifest.modules.filter((item) => item.status === "未评测").map((item) => item.moduleId);
  for (const id of ["production-bridge", "mainnet-deployment", "standards-certification", "solidity-dual-token", "zk-soundness"]) {
    assert.ok(unfinished.includes(id), id);
  }
  assert.equal(unfinished.includes("w3c-bitstring-status-list"), false);
  assert.equal(manifest.conformanceClaim.passed, true);
  assert.match(manifest.conformanceClaim.statement, /not certification/);
  assert.throws(() => refuseMustWaiver(), /cannot be waived/);
});
