import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) => readFileSync(path, "utf8");

test("compose, the images and the workflows use one Foundry release", () => {
  const images = ["deploy/Dockerfile", "deploy/Dockerfile.foundry", "deploy/docker-compose.yml"].flatMap((path) => [...read(path).matchAll(/foundry-rs\/foundry:v?(\S+)/g)]);
  const tools = [".github/workflows/ci.yml", ".github/workflows/acceptance.yml"].flatMap((path) => [...read(path).matchAll(/foundry-toolchain@.*\n\s+with:\n\s+version: (\S+)/g)]);
  assert.deepEqual([images.length, tools.length], [4, 2]);
  const releases = [...images, ...tools].map((match) => match[1]);
  assert.deepEqual([...new Set(releases)], [releases[0]]);
  assert.match(String(releases[0]), /^\d+\.\d+\.\d+$/);
});

test("CI also runs the tests on the oldest Node version that is allowed", () => {
  const { engines } = JSON.parse(read("package.json")) as { engines: { node: string } };
  const oldest = /^>=(\d+\.\d+)$/.exec(engines.node)?.[1];
  assert.ok(oldest, engines.node);
  assert.ok(read(".github/workflows/ci.yml").includes(`          node-version: ${oldest}.0\n`), oldest);
});

test("compose passes every optional setting on to the API", () => {
  const sources = read("packages/vc-api/src/settings.ts") + read("packages/server/src/main.ts");
  const names = new Set(sources.match(/RWAIX_(?:VC|JOURNAL)_[A-Z_]+/g));
  assert.equal(names.size, 13);
  // Private keys do not belong in the .env file that compose reads.
  for (const key of ["RWAIX_VC_EDDSA_SEED_HEX", "RWAIX_VC_ECDSA_KEY_HEX"]) assert.ok(names.delete(key), key);
  const compose = read("deploy/docker-compose.yml");
  for (const name of names) assert.ok(compose.includes(`      ${name}: \${${name}:-}\n`), name);
});
