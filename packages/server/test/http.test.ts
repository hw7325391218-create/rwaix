import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { start } from "../src/main.js";

test("paper UI serves the NFT trade first and keeps static files intact", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "rwaix-ui-"));
  const started = await start({ host: "127.0.0.1", port: 0, databaseUrl: "", dataDir });
  const base = `http://${started.host}:${started.port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.headers.get("x-rwaix-mode"), "paper-test-only");
    const healthBody = await health.json() as { ok: boolean; paperTestOnly: boolean; issuerDid: string };
    assert.equal(healthBody.ok && healthBody.paperTestOnly, true);
    assert.equal(healthBody.issuerDid, "did:web:127.0.0.1%3A8787");
    const did = await fetch(`${base}/did.json`);
    const didBody = await did.json() as { id: string };
    assert.equal(did.status, 200);
    assert.equal(didBody.id, healthBody.issuerDid);
    const wellKnown = await fetch(`${base}/.well-known/did.json`);
    const wellKnownBody = await wellKnown.json() as { id: string };
    assert.equal(wellKnownBody.id, healthBody.issuerDid);
    const page = await fetch(`${base}/`);
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    const html = await page.text();
    assert.match(html, /<!doctype html>/i);
    assert.match(html, /type="module"/);
    assert.match(html, /href="\/app\.css"/);
    assert.match(html, /src="\/app\.js"/);
    assert.match(html, /RWAIX/);
    assert.match(html, /NFT/);
    assert.match(html, /实现与测试范围/);
    assert.match(html, /新建本地演示/);
    const script = await fetch(`${base}/app.js`);
    const source = await script.text();
    assert.match(source, /\/api\/scenarios\//);
    assert.match(source, /run\("nft"\)/);
    assert.doesNotMatch(source, /^\{/);
    const issued = await fetch(`${base}/vc-api/credentials/issue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        credential: {
          "@context": ["https://www.w3.org/ns/credentials/v2"],
          type: ["VerifiableCredential"],
          credentialSubject: { id: "did:example:subject" },
        },
      }),
    });
    assert.equal(issued.status, 200);
    const issuedBody = await issued.json() as { verifiableCredential?: { proof?: { cryptosuite?: string } } };
    assert.equal(issuedBody.verifiableCredential?.proof?.cryptosuite, "eddsa-rdfc-2022");
    const catalog = await fetch(`${base}/api/scenarios`);
    const body = await catalog.json() as { scenarios: string[] };
    assert.deepEqual(body.scenarios, ["nft", "identity", "content", "data", "supply", "agent", "compute", "device"]);
    const identity = await fetch(`${base}/api/scenarios/identity/run`, { method: "POST" });
    const report = await identity.json() as { decision: string; feeSplit: Array<{ assetId: string; amount: string }>; reconciliation: { disputesResolvedBySilence: number } };
    assert.equal(report.decision, "ALLOW");
    assert.equal(report.feeSplit[0]?.assetId, "USD_TEST");
    assert.equal(report.feeSplit[0]?.amount, "0");
    assert.equal(report.feeSplit[1]?.assetId, "RWAIX_TEST");
    assert.equal(report.feeSplit[1]?.amount, "0");
    assert.equal(report.reconciliation.disputesResolvedBySilence, 0);
    const nft = await fetch(`${base}/api/scenarios/nft/run`, { method: "POST" });
    const nftReport = await nft.json() as {
      decision: string;
      feeSplit: Array<{ assetId: string; amount: string; state: string }>;
      outOfScope: { decision: string };
      copyrightDecision: string;
      dispute: string;
      reconciliation: { dischargeState?: string; disputesResolvedBySilence: number };
      ledgers: { rights: unknown[] };
      disclosure: { scopeZh: string; unfinishedZh: string };
    };
    assert.equal(nftReport.decision, "ALLOW");
    assert.equal(nftReport.feeSplit[0]?.assetId, "USD_TEST");
    assert.equal(nftReport.feeSplit[0]?.amount, "12000");
    assert.equal(nftReport.feeSplit[1]?.assetId, "RWAIX_TEST");
    assert.equal(nftReport.feeSplit[1]?.amount, "0");
    assert.equal(nftReport.feeSplit[1]?.state, "OPEN");
    assert.equal(nftReport.outOfScope.decision, "DENY");
    assert.equal(nftReport.copyrightDecision, "DENY");
    assert.equal(nftReport.dispute, "OPEN");
    assert.equal(nftReport.reconciliation.dischargeState, "DISCHARGED");
    assert.equal(nftReport.reconciliation.disputesResolvedBySilence, 0);
    assert.equal(nftReport.ledgers.rights.length, 0);
    assert.match(nftReport.disclosure.scopeZh, /12000/);
    assert.match(nftReport.disclosure.unfinishedZh, /未完成的生产条件/);
    const cross = await fetch(`${base}/api/scenarios/cross/run`, { method: "POST" });
    const chain = await cross.json() as { ok: boolean; dispute?: string; trades?: string[] };
    assert.equal(chain.ok, true);
    assert.equal(chain.dispute, "OPEN");
    assert.equal(chain.trades?.length, 3);
    const network = await fetch(`${base}/api/network`);
    const networkBody = await network.json() as { name: string; chainId: number; mainnet: boolean; signsOnBehalf: boolean };
    assert.equal(networkBody.name, "local");
    assert.equal(networkBody.chainId, 31337);
    assert.equal(networkBody.mainnet, false);
    assert.equal(networkBody.signsOnBehalf, false);
    const refused = await fetch(`${base}/api/network/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmation: "MAINNET" }) });
    assert.equal(refused.status, 403);
    const deploy = await fetch(`${base}/deploy.html`);
    const deployHtml = await deploy.text();
    assert.match(deployHtml, /MAINNET/);
    assert.match(deployHtml, /data-net="local"/);
    assert.match(deployHtml, /no private key/);
    assert.match(deployHtml, /href="\/app\.css"/);
    assert.match(deployHtml, /src="deploy\.js"/);
    assert.doesNotMatch(deployHtml, /type="password"/);
    assert.doesNotMatch(deployHtml, /name="privateKey"/);
    const guard = await fetch(`${base}/wallet-guard.js`);
    assert.equal(guard.status, 200);
    assert.match(guard.headers.get("content-type") ?? "", /^text\/javascript/);
    await guard.text();
    const garbled = await fetch(`${base}/api/network/confirm`, { method: "POST", body: Buffer.from([0x22, 0xff, 0x22]) });
    assert.equal(garbled.status, 400);
    assert.deepEqual(await garbled.json(), { error: "BAD_REQUEST" });
    const missing = await fetch(`${base}/%2e%2e/%2e%2e/package.json`);
    assert.notEqual(missing.status, 200);
    assert.doesNotMatch(await missing.text(), /rwaix-reference/);
    const oversized = await new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
      let settled = false;
      const req = request(`${base}/api/scenarios/nft/run`, {
        method: "POST",
        headers: { "content-length": String(2 * 1024 * 1024 + 1) },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          settled = true;
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        });
      });
      req.on("error", (err) => { if (!settled) reject(err); });
      req.flushHeaders();
    });
    assert.equal(oversized.status, 413);
    assert.deepEqual(oversized.body, { error: "BODY_TOO_LARGE" });
    assert.match(await (await fetch(`${base}/metrics`)).text(), /^rwaix_journal_entries 3$/m);
    const unavailable = await fetch(`${base}/api/deploy/initcode?contract=constructor`);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: "BYTECODE_UNAVAILABLE", message: "bytecode unavailable" });
  } finally {
    started.server.close();
    await started.closed;
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("one request cannot break the server for the others", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "rwaix-shared-"));
  const started = await start({ host: "127.0.0.1", port: 0, databaseUrl: "", dataDir });
  t.after(async () => { started.server.close(); await started.closed; await rm(dataDir, { recursive: true, force: true }); });
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`http://${started.host}:${started.port}${path}`, { method: "POST", body: JSON.stringify(body) });
    await response.text();
    return response.status;
  };
  const issue = (context: unknown[], more: object = {}) => post("/vc-api/credentials/issue", { credential: { "@context": ["https://www.w3.org/ns/credentials/v2", ...context], type: ["VerifiableCredential"], credentialSubject: { id: "did:example:s", ...more } } });
  // This id resolves to "__proto__", which jsonld would use as the key of an object.
  assert.equal(await issue([{ "@base": "x", link: { "@id": "urn:x:link", "@type": "@id" } }], { link: "./__proto__" }), 400);
  assert.equal(await issue([]), 200);
  assert.equal(await post("/api/scenarios/cross/run", {}), 200);
  // Even a key that no check knows about cannot reach the prototype of all objects.
  assert.throws(() => Object.assign(Object.prototype, { broken: true }), TypeError);
});

test("SIGTERM closes the server and keeps the journal", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "rwaix-stop-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  // The same command as deploy/Dockerfile.
  const child = spawn(process.execPath, ["--import", "tsx", "packages/server/src/main.ts"], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)),
    env: { ...process.env, PORT: "0", DATA_DIR: dataDir, DATABASE_URL: "", RWAIX_NETWORK: "local" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => { child.kill("SIGKILL"); });
  const exited = once(child, "exit");
  let output = "";
  for await (const chunk of child.stdout) {
    output += String(chunk);
    if (output.includes("\n")) break;
  }
  const base = /http:\/\/[\d.]+:\d+/.exec(output)?.[0];
  const run = await fetch(`${base}/api/scenarios/identity/run`, { method: "POST" });
  assert.equal(run.status, 200);
  await run.text();
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  const restarted = await start({ host: "127.0.0.1", port: 0, databaseUrl: "", dataDir });
  const health = await (await fetch(`http://${restarted.host}:${restarted.port}/health`)).json() as { journal: number };
  assert.equal(health.journal, 1);
  restarted.server.close();
  await restarted.closed;
});

test("both servers start when their path leads through a symlink", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "rwaix-link-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  await symlink(root, join(directory, "current"));
  for (const script of ["server/src/main.ts", "vc-api/src/main.ts"]) {
    const child = spawn(process.execPath, ["--import", "tsx", join(directory, "current/packages", script)], {
      cwd: root,
      env: { ...process.env, PORT: "0", VC_API_PORT: "0", DATA_DIR: join(directory, "data"), DATABASE_URL: "", RWAIX_NETWORK: "local" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = once(child, "exit");
    const [output] = await Promise.race([once(child.stdout, "data"), exited]);
    child.kill("SIGKILL");
    await exited;
    assert.match(String(output), /^RWAIX .* http:\/\/127\.0\.0\.1:\d+/, script);
  }
});

test("the journal can be limited, and an open issuer with injected keys does not start", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "rwaix-keep-"));
  const names = ["RWAIX_JOURNAL_KEEP", "RWAIX_VC_ECDSA_KEY_HEX", "RWAIX_VC_ISSUE_TOKEN", "RWAIX_VC_OPEN_ISSUER"] as const;
  const before = names.map((name) => [name, process.env[name]] as const);
  t.after(async () => {
    for (const [name, value] of before) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(dataDir, { recursive: true, force: true });
  });
  for (const name of names) delete process.env[name];
  process.env.RWAIX_JOURNAL_KEEP = "2";
  const options = { host: "127.0.0.1", port: 0, databaseUrl: "", dataDir };
  const started = await start(options);
  const base = `http://${started.host}:${started.port}`;
  for (let i = 0; i < 4; i++) await (await fetch(`${base}/api/scenarios/identity/run`, { method: "POST" })).text();
  assert.equal((await (await fetch(`${base}/health`)).json() as { journal: number }).journal, 2);
  started.server.close();
  await started.closed;
  process.env.RWAIX_JOURNAL_KEEP = "-1";
  await assert.rejects(start(options), /RWAIX_JOURNAL_KEEP/);
  delete process.env.RWAIX_JOURNAL_KEEP;

  process.env.RWAIX_VC_ECDSA_KEY_HEX = "11".repeat(32);
  await assert.rejects(start({ ...options, host: "0.0.0.0" }), /RWAIX_VC_ISSUE_TOKEN/);
  process.env.RWAIX_VC_ISSUE_TOKEN = "test-token-with-32-characters-or-more";
  const guarded = await start(options);
  const refused = await fetch(`http://127.0.0.1:${guarded.port}/vc-api/credentials/issue`, { method: "POST", body: "{}" });
  assert.equal(refused.status, 401);
  await refused.text();
  guarded.server.close();
  await guarded.closed;
});
