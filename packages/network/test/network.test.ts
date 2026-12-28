import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { creationCode, redactRpc, resolveNetwork, verifyDeployment } from "../src/index.js";

const admin = "0x1111111111111111111111111111111111111111";

test("default network is local and mainnet needs an opt-in plus typed MAINNET", () => {
  const local = resolveNetwork({});
  assert.equal(local.name, "local");
  assert.equal(local.chainId, 31337);
  assert.equal(local.mainnet, false);
  assert.equal(local.finalityDepth, 2);
  assert.throws(() => resolveNetwork({ RWAIX_NETWORK: "mainnet" }), /RWAIX_MAINNET_OPT_IN/);
  assert.throws(() => resolveNetwork({ RWAIX_NETWORK: "mainnet", RWAIX_MAINNET_OPT_IN: "1" }), /MAINNET/);
  const mainnet = resolveNetwork({
    RWAIX_NETWORK: "mainnet",
    RWAIX_MAINNET_OPT_IN: "1",
    RWAIX_MAINNET_CONFIRMATION: "MAINNET",
    RWAIX_RPC_URL: "https://user:secret@example.invalid/v1/KEY",
    RWAIX_TOKEN_ADDRESS: admin,
  });
  assert.equal(mainnet.chainId, 1);
  assert.equal(mainnet.finalityDepth, 64);
  assert.equal(redactRpc(mainnet.rpcUrl), "https://example.invalid");
  const sepolia = resolveNetwork({ RWAIX_NETWORK: "sepolia", RWAIX_CHAIN_ID: "11155111" });
  assert.equal(sepolia.chainId, 11155111);
  assert.equal(sepolia.finalityDepth, 12);
  assert.throws(() => resolveNetwork({ RWAIX_NETWORK: "sepolia", RWAIX_CHAIN_ID: "1" }), /does not match/);
});

test("creation code appends the admin argument and does not contain a key", () => {
  const code = creationCode("0x6001", admin);
  assert.equal(code, `0x6001${admin.slice(2).padStart(64, "0")}`);
  assert.throws(() => creationCode("0x6001", "0x1234"), /admin/);
});

test("deployment verifier accepts a matching chain with issuance disabled", async () => {
  const config = resolveNetwork({ RWAIX_NETWORK: "sepolia", RWAIX_TOKEN_ADDRESS: admin, RWAIX_DCNFT_ADDRESS: admin });
  const report = await verifyDeployment({
    async chainId() {
      return 11155111;
    },
    async getCode() {
      return "0x6001";
    },
    async call(_to, data) {
      if (data === "0xa8590135") return `0x${"0".repeat(64)}`;
      return `0x${"0".repeat(64)}`;
    },
  }, config);
  assert.equal(report.ok, true);
  assert.equal(report.checks.every((item) => item.status === "issuance-disabled"), true);
  const mismatch = await verifyDeployment({
    async chainId() {
      return 1;
    },
    async getCode() {
      return "0x6001";
    },
    async call() {
      return "0x";
    },
  }, config);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, "chain-id-mismatch");
});

test("deployment verifier probes each shell with the getters it has", async () => {
  const token = admin;
  const dcnft = "0x2222222222222222222222222222222222222222";
  const config = resolveNetwork({ RWAIX_TOKEN_ADDRESS: token, RWAIX_DCNFT_ADDRESS: dcnft });
  const getters = new Map([[`${token} 0xa8590135`, "0x0"], [`${token} 0x18160ddd`, "0x0"], [`${dcnft} 0xa8590135`, "0x0"]]);
  const chain = {
    chainId: async () => 31337,
    getCode: async (_address: string) => "0x6001",
    call: async (to: string, data: string) => {
      const word = getters.get(`${to} ${data}`);
      if (word === undefined) throw new Error("execution reverted");
      return word;
    },
  };
  assert.deepEqual(await verifyDeployment(chain, config), {
    ok: true,
    remoteChainId: 31337,
    checks: [
      { label: "rwaix", address: token, status: "issuance-disabled", totalSupply: "0" },
      { label: "dcnft", address: dcnft, status: "issuance-disabled" },
    ],
  });

  getters.set(`${dcnft} 0xa8590135`, "0x1");
  const enabled = await verifyDeployment(chain, config);
  assert.deepEqual([enabled.ok, enabled.checks[1]?.status], [false, "issuance-enabled"]);

  const unreachable = await verifyDeployment({ ...chain, getCode: async () => { throw new Error("RPC failed: eth_getCode"); } }, config);
  assert.deepEqual([unreachable.ok, unreachable.checks.map((check) => check.status)], [false, ["call-failed", "call-failed"]]);
});

test("issuance deploy script refuses private keys and forge's interactive key prompt", () => {
  const script = "contracts/script/deploy-issuance.sh";
  const source = readFileSync("contracts/script/DeployIssuance.s.sol", "utf8");
  assert.doesNotMatch(source, /enableIssuance\(/);
  assert.doesNotMatch(source, /PRIVATE_KEY/);
  assert.match(source, /totalSupply\(\) == 0/);
  const env: NodeJS.ProcessEnv = { ...process.env, PRIVATE_KEY: "not-a-key" };
  const refused = spawnSync("bash", [script, "--ledger"], { encoding: "utf8", env });
  assert.notEqual(refused.status, 0);
  assert.match(`${refused.stderr}`, /private key/);
  const clean: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["PRIVATE_KEY", "FOUNDRY_PRIVATE_KEY", "DEPLOYER_PRIVATE_KEY", "MNEMONIC", "FOUNDRY_MNEMONIC"]) {
    delete clean[key];
  }
  const interactive = spawnSync("bash", [script, "--interactive"], { encoding: "utf8", env: clean });
  assert.notEqual(interactive.status, 0);
  assert.match(`${interactive.stderr}`, /private-key prompt/);
  for (const [argument, message] of [["--private-key=0xsecret", /refusing --private-key:/], ["0xsecret", /unknown argument/]] as const) {
    const { status, stdout, stderr } = spawnSync("bash", [script, "--ledger", argument], { encoding: "utf8", env: clean });
    assert.equal(status, 2);
    assert.match(stderr, message);
    assert.doesNotMatch(stdout + stderr, /0xsecret/, "the script printed a key it was given");
  }
});

/** Runs a command in a terminal of its own and types its input there. `pty.spawn` does not return on every system. */
const IN_A_TERMINAL = `
import os, pty, sys
pid, terminal = pty.fork()
if pid == 0: os.execvp(sys.argv[1], sys.argv[1:])
os.write(terminal, sys.stdin.buffer.read())
while True:
    try: data = os.read(terminal, 4096)
    except OSError: break
    if not data: break
    os.write(1, data)
sys.exit(os.waitpid(pid, 0)[1] >> 8)
`;

/** Runs a deployment script with stand-ins for Foundry. They note how they are called and use no network. */
function withStandIns(script: string, args: string[], env: NodeJS.ProcessEnv, typed?: string) {
  const dir = mkdtempSync(join(tmpdir(), "rwaix-stand-ins-"));
  const note = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  try {
    for (const name of ["anvil", "cast", "forge"]) {
      writeFileSync(join(dir, name), `#!/usr/bin/env bash
echo "${name} $*" >> "${dir}/calls"
echo "\${RWAIX_RPC_URL:-} \${RWAIX_FORK_RPC_URL:-} \${RWAIX_MAINNET_CONFIRMATION:-}" >> "${dir}/environment"
# Like the real one, a local node answers only after it has started.
[[ "$*" != "chain-id --rpc-url http://127.0.0.1:"* ]] || grep -q "^anvil " "${dir}/calls" || exit 1
case "$1" in chain-id) echo "$CHAIN" ;; inspect | abi-encode) echo 0x00 ;; estimate | gas-price) echo 1 ;; esac
`, { mode: 0o755 });
    }
    const command = ["bash", `contracts/script/${script}.sh`, ...args];
    // The script reads the typed words from a terminal only.
    if (typed !== undefined) command.unshift("python3", "-c", IN_A_TERMINAL);
    const { PATH, HOME } = process.env;
    const options = { encoding: "utf8", input: typed ?? "", env: { HOME, PATH: `${dir}:${PATH}`, CHAIN: "31337", ...env }, timeout: 10_000 } as const;
    const { status, stdout, stderr } = spawnSync(command[0]!, command.slice(1), options);
    return { status, output: stdout + stderr, calls: note("calls"), environment: note("environment") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the deployment scripts give Foundry the name of the RPC endpoint, never its URL", () => {
  const url = "https://rpc.invalid/v2/ACCESS-KEY";
  const names = readFileSync("contracts/foundry.toml", "utf8");
  assert.match(names, /^issuance = "\$\{RWAIX_RPC_URL\}"$/m);
  assert.match(names, /^fork = "\$\{RWAIX_FORK_RPC_URL\}"$/m);

  for (const variable of ["RWAIX_RPC_URL", "CHAIN_A_RPC"]) {
    const run = withStandIns("deploy-issuance", ["--ledger"], { [variable]: url, RWAIX_ADMIN: admin }, "DEPLOY\n");
    assert.equal(run.status, 0, run.output);
    assert.match(run.calls, /^cast chain-id --rpc-url issuance$/m);
    assert.match(run.calls, /^cast gas-price --rpc-url issuance$/m);
    assert.equal(run.calls.match(/^cast estimate --rpc-url issuance /gm)?.length, 2);
    assert.match(run.calls, new RegExp(`^forge script script/DeployIssuance.s.sol --rpc-url issuance --broadcast --slow --sender ${admin} --ledger$`, "m"));
    assert.ok(run.environment.trimEnd().split("\n").every((line) => line.split(" ")[0] === url), "every call finds the URL in the environment");
    assert.doesNotMatch(run.calls + run.output, /ACCESS-KEY/);
  }

  const fork = withStandIns("fork-dry-run", [], { RWAIX_FORK_RPC_URL: url });
  assert.match(fork.output, /fork chain id is 31337, expected 1/);
  assert.match(fork.calls, /^anvil --fork-url fork --port 18545 --silent$/m);
  assert.doesNotMatch(fork.calls + fork.output, /ACCESS-KEY/);
});

test("the issuance script reaches mainnet only with the opt-in, a terminal and both typed words", () => {
  const env = { RWAIX_NETWORK: "mainnet", RWAIX_RPC_URL: "https://rpc.invalid", RWAIX_ADMIN: admin, CHAIN: "1" };
  const optIn = { ...env, RWAIX_MAINNET_OPT_IN: "1" };
  const closed = withStandIns("deploy-issuance", ["--ledger"], env, "MAINNET\nDEPLOY\n");
  assert.deepEqual([closed.status, closed.calls], [2, ""]);
  assert.match(closed.output, /RWAIX_MAINNET_OPT_IN=1/);

  for (const [run, message] of [
    [withStandIns("deploy-issuance", ["--ledger"], optIn), /without a typed confirmation on a terminal/],
    [withStandIns("deploy-issuance", ["--ledger"], optIn, "mainnet\nDEPLOY\n"), /confirmation was not MAINNET; nothing was broadcast/],
    [withStandIns("deploy-issuance", ["--ledger"], optIn, "MAINNET\nyes\n"), /confirmation was not DEPLOY; nothing was broadcast/],
    [withStandIns("deploy-issuance", ["--ledger"], { ...optIn, CHAIN: "31337" }, "MAINNET\nDEPLOY\n"), /does not match mainnet/],
  ] as const) {
    assert.equal(run.status, 2, run.output);
    assert.match(run.output, message);
    assert.doesNotMatch(run.calls, /^forge script/m);
  }

  const confirmed = withStandIns("deploy-issuance", ["--trezor"], optIn, "MAINNET\nDEPLOY\n");
  assert.equal(confirmed.status, 0, confirmed.output);
  assert.match(confirmed.calls, /^forge script .* --trezor$/m);
  assert.match(confirmed.environment.trimEnd().split("\n").at(-1)!, / MAINNET$/);
});
