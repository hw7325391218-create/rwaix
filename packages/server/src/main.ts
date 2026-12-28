import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest } from "@rwaix/conformance";
import { didDocument, didKeyFromSigner, didWeb } from "@rwaix/identity";
import { ChainIndexer, JsonRpcChain } from "@rwaix/indexer";
import { creationCode, redactRpc, resolveNetwork, verifyDeployment, type NetworkConfig } from "@rwaix/network";
import { journalLength, openDatabase, saveDocument, trimJournal } from "@rwaix/persistence";
import { keyFromSeed } from "@rwaix/protocol";
import { PROFILE_IDS, runCrossScenario, runProfile } from "@rwaix/scenarios";
import { assertIssuerGuarded, handleVcApi, readRequestBody, VcApiError } from "@rwaix/vc-api";

const root = join(dirname(fileURLToPath(import.meta.url)), "../web");
const issuer = keyFromSeed("server-issuer");
const issuerDid = didWeb(process.env.DID_AUTHORITY ?? "127.0.0.1:8787");
const document = didDocument(issuerDid, issuer.publicKey);

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

function send(response: ServerResponse, status: number, body: unknown, contentType = "application/json; charset=utf-8", mode = "paper-test-only"): void {
  const payload =
    typeof body === "string" || Buffer.isBuffer(body) || body instanceof Uint8Array
      ? body
      : JSON.stringify(body);
  response.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": "script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    "x-rwaix-mode": mode,
  });
  response.end(payload);
}

function networkView(network: NetworkConfig) {
  return {
    name: network.name,
    chainId: network.chainId,
    mainnet: network.mainnet,
    finalityDepth: network.finalityDepth,
    rpcConfigured: Boolean(network.rpcUrl),
    rpcHost: redactRpc(network.rpcUrl),
    rwaixAddress: network.rwaixAddress ?? null,
    dcnftAddress: network.dcnftAddress ?? null,
    issuance: "disabled-until-legal-and-compliance-sign-off",
    signsOnBehalf: false,
    optIn: process.env.RWAIX_MAINNET_OPT_IN === "1",
  };
}

function initCode(contractName: string, admin: string): string {
  const files: Record<string, string> = {
    RwaixToken: "RwaixToken.sol/RwaixToken.json",
    RwaixDcnft: "RwaixDcnft.sol/RwaixDcnft.json",
  };
  if (!Object.hasOwn(files, contractName)) throw new Error("unknown contract");
  const relative = files[contractName];
  const file = join(root, "../../../contracts/out", relative);
  const artifact = JSON.parse(readFileSync(file, "utf8")) as { bytecode?: { object?: string } };
  const bytecode = artifact.bytecode?.object;
  if (!bytecode) throw new Error("missing bytecode");
  return creationCode(bytecode, admin);
}

/** The number of journal entries to keep. Without the setting, the journal keeps everything. */
function journalLimit(): number | undefined {
  const value = process.env.RWAIX_JOURNAL_KEEP?.trim();
  if (!value) return undefined;
  if (!/^[1-9]\d{0,8}$/.test(value)) throw new Error("RWAIX_JOURNAL_KEEP must be a whole number from 1");
  return Number(value);
}

export async function start(options?: { host?: string; port?: number; databaseUrl?: string; dataDir?: string }) {
  const host = options?.host ?? process.env.BIND_HOST ?? "127.0.0.1";
  const port = options?.port ?? Number(process.env.PORT ?? 8787);
  assertIssuerGuarded(host);
  const journalKeep = journalLimit();
  const network = resolveNetwork(process.env);
  const mode = network.mainnet ? "mainnet-opt-in" : "paper-test-only";
  const databaseUrl = options?.databaseUrl ?? process.env.DATABASE_URL;
  const sql = await openDatabase({ databaseUrl, dataDir: options?.dataDir ?? process.env.DATA_DIR ?? join(process.cwd(), "data/pglite") });
  let journal = 0;
  let chainHead = "not-configured";
  let conformance: ReturnType<typeof buildManifest> | undefined;
  const record = async (id: string, result: unknown) => {
    await saveDocument(sql, "scenario", id, result, new Date().toISOString().slice(0, 19) + "Z", "scenario");
    journal = journalKeep === undefined ? journal + 1 : await trimJournal(sql, journalKeep);
  };
  const server = createServer({ headersTimeout: 15_000, requestTimeout: 60_000 }, async (request, response) => {
    try {
      const url = URL.parse(request.url ?? "/", "http://127.0.0.1");
      if (!url) {
        send(response, 400, { error: "BAD_REQUEST" }, undefined, mode);
        return;
      }
      if (url.pathname === "/health") {
        send(response, 200, {
          ok: true,
          paperTestOnly: !network.mainnet,
          issuerDid,
          network: network.name,
          chainId: network.chainId,
          storage: databaseUrl ? "postgres" : "pglite",
          journal,
          chainHead,
        }, "application/json; charset=utf-8", mode);
        return;
      }
      if (url.pathname === "/api/network" && request.method === "GET") {
        send(response, 200, networkView(network), "application/json; charset=utf-8", mode);
        return;
      }
      if (url.pathname === "/api/network/confirm" && request.method === "POST") {
        const raw = await readRequestBody(request);
        let confirmation = "";
        try {
          confirmation = String((JSON.parse(raw) as { confirmation?: unknown }).confirmation ?? "");
        } catch {
          confirmation = "";
        }
        if (process.env.RWAIX_MAINNET_OPT_IN !== "1" || confirmation !== "MAINNET") {
          send(response, 403, {
            ok: false,
            error: "MAINNET_CONFIRMATION_REQUIRED",
            message: "Mainnet requires RWAIX_MAINNET_OPT_IN=1 on the server and the typed confirmation MAINNET. This server does not sign.",
          }, "application/json; charset=utf-8", mode);
          return;
        }
        send(response, 200, { ok: true, signsOnBehalf: false }, "application/json; charset=utf-8", mode);
        return;
      }
      if (url.pathname === "/api/network/verify" && request.method === "GET") {
        if (!network.rpcUrl) {
          send(response, 200, { ok: false, reason: "rpc-not-configured", checks: [] }, "application/json; charset=utf-8", mode);
          return;
        }
        const report = await verifyDeployment(new JsonRpcChain(network.rpcUrl), network);
        send(response, 200, report, "application/json; charset=utf-8", mode);
        return;
      }
      if (url.pathname === "/api/deploy/initcode" && request.method === "GET") {
        const contractName = url.searchParams.get("contract") ?? "";
        const admin = url.searchParams.get("admin") ?? "";
        try {
          send(response, 200, { contract: contractName, initCode: initCode(contractName, admin), signsOnBehalf: false }, "application/json; charset=utf-8", mode);
        } catch {
          send(response, 503, { error: "BYTECODE_UNAVAILABLE", message: "bytecode unavailable" }, "application/json; charset=utf-8", mode);
        }
        return;
      }
      if (url.pathname === "/metrics") {
        send(response, 200, `rwaix_up 1\nrwaix_journal_entries ${journal}\nrwaix_paper_test_only ${network.mainnet ? 0 : 1}\nrwaix_chain_id ${network.chainId}\n`, "text/plain; charset=utf-8", mode);
        return;
      }
      if (url.pathname === "/vc-api" || url.pathname.startsWith("/vc-api/")) {
        await handleVcApi(request, response);
        return;
      }
      if (url.pathname === "/.well-known/did.json" || url.pathname === "/identity/did.json" || url.pathname === "/did.json") {
        send(response, 200, document, "application/json; charset=utf-8", mode);
        return;
      }
      if (url.pathname === "/api/scenarios" && request.method === "GET") {
        send(response, 200, { scenarios: PROFILE_IDS, cross: "section-19", issuerDid, issuerKey: didKeyFromSigner(issuer) }, "application/json; charset=utf-8", mode);
        return;
      }
      if (url.pathname === "/api/conformance" && request.method === "GET") {
        conformance ??= buildManifest({ includeForge: false }).catch((error) => {
          conformance = undefined;
          throw error;
        });
        send(response, 200, await conformance, "application/json; charset=utf-8", mode);
        return;
      }
      const run = url.pathname.match(/^\/api\/scenarios\/([a-z0-9-]+)\/run$/);
      if (run && request.method === "POST") {
        await readRequestBody(request);
        const id = run[1];
        if (id === "cross") {
          const result = runCrossScenario();
          await record("cross", result);
          send(response, result.ok ? 200 : 422, result, "application/json; charset=utf-8", mode);
          return;
        }
        if (!PROFILE_IDS.includes(id as (typeof PROFILE_IDS)[number])) {
          send(response, 404, { error: "NOT_FOUND" }, "application/json; charset=utf-8", mode);
          return;
        }
        const report = runProfile(id as (typeof PROFILE_IDS)[number]);
        await record(id, report);
        send(response, 200, report, "application/json; charset=utf-8", mode);
        return;
      }
      const relative = (url.pathname === "/" ? "index.html" : url.pathname).replace(/^\/+/, "");
      const file = resolve(root, relative);
      if (file !== root && !file.startsWith(`${root}${sep}`)) {
        send(response, 404, { error: "NOT_FOUND" }, "application/json; charset=utf-8", mode);
        return;
      }
      let body: Buffer;
      try {
        body = await readFile(file);
      } catch {
        send(response, 404, { error: "NOT_FOUND" }, "application/json; charset=utf-8", mode);
        return;
      }
      const ext = file.slice(file.lastIndexOf("."));
      send(response, 200, body, types[ext] ?? "application/octet-stream", mode);
    } catch (error) {
      if (error instanceof VcApiError) {
        const tooLarge = error.status === 413;
        if (tooLarge) response.setHeader("connection", "close");
        send(response, error.status, { error: tooLarge ? "BODY_TOO_LARGE" : "BAD_REQUEST" }, undefined, mode);
        return;
      }
      send(response, 500, { error: "SERVER", message: "request failed" }, "application/json; charset=utf-8", mode);
    }
  });
  try {
    journal = journalKeep === undefined ? await journalLength(sql) : await trimJournal(sql, journalKeep);
    server.listen(port, host);
    await once(server, "listening");
  } catch (error) {
    await sql.close();
    throw error;
  }
  const chainRpc = network.rpcUrl;
  let timer: NodeJS.Timeout | undefined;
  if (chainRpc) {
    const chain = new JsonRpcChain(chainRpc);
    const indexer = new ChainIndexer(sql, chain, String(network.chainId), network.finalityDepth);
    const follow = async () => {
      try {
        const remoteId = await chain.chainId();
        if (remoteId !== network.chainId) {
          chainHead = `chain-id-mismatch:${remoteId}`;
          return;
        }
        await indexer.poll();
        const latest = await chain.latest();
        chainHead = latest ? `${latest.number}:${latest.hash}` : "empty";
      } catch {
        chainHead = "chain-error";
      } finally {
        if (server.listening) timer = setTimeout(() => void follow(), 4000).unref();
      }
    };
    void follow();
  }
  const closed = new Promise<void>((resolveClosed) => server.once("close", () => {
    clearTimeout(timer);
    void sql.close().catch(() => console.error("Database close failed")).finally(resolveClosed);
  }));
  const address = server.address();
  const bound = typeof address === "object" && address ? address.port : port;
  return { server, host, port: bound, issuerDid, closed };
}

const script = process.argv[1];
// Compare real paths, so that a path with a symlink in it, such as a "current" release, starts the server too.
if (script && existsSync(script) && realpathSync(script) === fileURLToPath(import.meta.url)) {
  const started = await start();
  console.log(`RWAIX paper/test UI http://${started.host}:${started.port} (${started.issuerDid})`);
  // Let open requests finish and close the database before a service manager resorts to SIGKILL.
  const stop = () => {
    started.server.close();
    setTimeout(() => process.exit(1), 8_000).unref();
    void started.closed.then(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
