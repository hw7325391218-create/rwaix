import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { digestPrefixed, validateBySchemaId } from "@rwaix/protocol";
import { buildManifest, checkSchemaFreeze, codeDigest, moduleStatuses, refuseMustWaiver } from "../src/execute.js";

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

  const { results } = manifest;
  assert.ok(moduleStatuses(results).every((item) => item.status === "pass"));
  for (const { vectorId } of results) {
    const failing = results.map((item) => (item.vectorId === vectorId ? { ...item, result: "fail" as const, notes: "broken" } : item));
    const failed = moduleStatuses(failing).filter((item) => item.status === "fail");
    assert.ok(failed.length > 0 && failed.every((item) => item.notes === "broken"), `${vectorId} fails no module`);
  }
  assert.ok(moduleStatuses([]).every((item) => item.status === "未评测"));
});

test("the code digest follows source files and ignores tests, output and dependencies", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rwaix-code-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["src", "test", "out", "node_modules"]) mkdirSync(join(dir, "packages/a", name), { recursive: true });
  const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
  write("VERSION", "1");
  write("packages/a/src/index.ts", "one");
  const before = codeDigest(dir, ["VERSION", "packages"]);
  for (const name of ["test", "out", "node_modules"]) write(`packages/a/${name}/index.ts`, "ignored");
  assert.equal(codeDigest(dir, ["VERSION", "packages"]), before);
  write("packages/a/src/index.ts", "two");
  assert.notEqual(codeDigest(dir, ["VERSION", "packages"]), before);
});
