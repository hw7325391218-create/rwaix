import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

// Runs the real page script against a stub DOM that only has the ids present in deploy.html.
const web = new URL("../web/", import.meta.url);
const html = readFileSync(new URL("deploy.html", web), "utf8");
const ALICE = `0x${"a1".repeat(20)}`;
const BOB = `0x${"b2".repeat(20)}`;
const CHAINS = { local: "0x7a69", sepolia: "0xaa36a7", mainnet: "0x1" } as const;
type Network = keyof typeof CHAINS;

class Element {
  dataset: Record<string, string> = {};
  textContent = "";
  value = "";
  checked = false;
  disabled = false;
  className = "";
  classList = { toggle() {} };
  private click?: () => unknown;
  addEventListener(type: string, listener: () => unknown) { if (type === "click") this.click = listener; }
  setAttribute() {}
  /** Like a browser, ignore clicks on a disabled button. */
  async press() { if (!this.disabled) await this.click?.(); }
}

interface Call { method: string; params?: Array<Record<string, unknown>> }

class Wallet {
  account = ALICE;
  chain: string = CHAINS.local;
  sent: Array<Record<string, unknown>> = [];
  /** Runs while the wallet prompt for the nth transaction is open. */
  onPrompt: (index: number) => void = () => {};
  switchAllowed = true;
  private listeners = new Map<string, (value: unknown) => void>();
  on? = (event: string, listener: (value: never) => void) => { this.listeners.set(event, listener as (value: unknown) => void); };
  moveTo(change: { account?: string; chain?: string }) {
    if (change.account !== undefined) { this.account = change.account; this.listeners.get("accountsChanged")?.(change.account ? [change.account] : []); }
    if (change.chain !== undefined) { this.chain = change.chain; this.listeners.get("chainChanged")?.(change.chain); }
  }
  async request({ method, params }: Call): Promise<unknown> {
    switch (method) {
      case "eth_requestAccounts":
      case "eth_accounts": return this.account ? [this.account] : [];
      case "eth_chainId": return this.chain;
      case "wallet_switchEthereumChain":
        if (!this.switchAllowed) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
        this.moveTo({ chain: String(params![0]!.chainId) });
        return null;
      case "eth_gasPrice": return "0x2";
      case "eth_estimateGas": return "0x5208";
      case "eth_sendTransaction": {
        const index = this.sent.length;
        this.sent.push(params![0]!);
        this.onPrompt(index);
        return `0x${String(index + 1).repeat(64)}`;
      }
      default: throw new Error(`unexpected ${method}`);
    }
  }
}

let pages = 0;
async function open(t: TestContext, options: { wallet?: Wallet; optIn?: boolean; delay?: () => Promise<void> } = {}) {
  const wallet = options.wallet ?? new Wallet();
  const elements = new Map([...html.matchAll(/ id="([^"]+)"/g)].map((match) => [`#${match[1]}`, new Element()]));
  const switches = [...html.matchAll(/data-net="([^"]+)"/g)].map((match) => Object.assign(new Element(), { dataset: { net: match[1]! } }));
  elements.get("#send")!.disabled = /id="send"[^>]* disabled/.test(html);
  const confirmations: unknown[] = [];
  const globals: Record<string, unknown> = {
    document: {
      documentElement: { dataset: {}, lang: "" },
      querySelector: (selector: string) => elements.get(selector) ?? null,
      querySelectorAll: (selector: string) => selector === "#switch button" ? switches : [],
    },
    window: { ethereum: wallet },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async (url: string, init?: { body: string }) => {
      if (url === "/api/network") return Response.json({ name: "local", chainId: 31337, optIn: false, signsOnBehalf: false });
      if (url === "/api/network/confirm") {
        const { confirmation } = JSON.parse(init!.body) as { confirmation: string };
        confirmations.push(confirmation);
        const ok = options.optIn === true && confirmation === "MAINNET";
        return Response.json(ok ? { ok, signsOnBehalf: false } : { ok, message: "refused by server" }, { status: ok ? 200 : 403 });
      }
      await options.delay?.();
      const query = new URL(url, "http://page").searchParams;
      return Response.json({ initCode: `0x${query.get("contract")}:${query.get("admin")}` });
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => { if (before) Object.defineProperty(globalThis, name, before); else Reflect.deleteProperty(globalThis, name); });
  }
  await import(new URL(`deploy.js?page=${pages += 1}`, web).href);
  const press = (id: string) => elements.get(id)!.press();
  return {
    wallet, confirmations, press,
    element: (id: string) => elements.get(id)!,
    result: () => elements.get("#result")!.textContent,
    select: (network: Network) => switches.find((item) => item.dataset.net === network)!.press(),
    /** Every step up to, but not including, the request for a signature. */
    async prepare(network: Network = "local") {
      await switches.find((item) => item.dataset.net === network)!.press();
      if (network === "mainnet") elements.get("#phrase")!.value = "MAINNET";
      await press("#connect");
      await press("#estimate");
      elements.get("#ack")!.checked = true;
    },
  };
}

const deployed = (wallet: Wallet) => wallet.sent.map((item) => item.data);

test("the deploy page requests both contracts once, on the selected chain", async (t) => {
  const page = await open(t);
  await page.prepare("sepolia");
  assert.match(page.element("#gas").textContent, /RwaixToken gas 21000\nRwaixDcnft gas 21000\ngas price wei 2\nestimated cost wei 84000/);
  await Promise.all([page.press("#send"), page.press("#send")]);
  await page.press("#send");
  assert.deepEqual(page.wallet.sent, ["RwaixToken", "RwaixDcnft"].map((name) => ({ from: ALICE, data: `0x${name}:${ALICE}`, chainId: CHAINS.sepolia })));
  assert.equal(page.result(), `RwaixToken 0x${"1".repeat(64)}\nRwaixDcnft 0x${"2".repeat(64)}`);
  await page.press("#estimate");
  assert.equal(page.element("#send").disabled, true, "a finished deployment is not offered again");
});

test("mainnet still needs the server opt-in, the typed word and the acknowledgement", async (t) => {
  const refused = await open(t, { optIn: false });
  await refused.prepare("mainnet");
  assert.deepEqual(refused.confirmations, ["MAINNET"]);
  assert.equal(refused.result(), "refused by server");
  refused.element("#send").disabled = false;
  await refused.press("#send");
  assert.equal(refused.wallet.sent.length, 0);

  const page = await open(t, { optIn: true });
  await page.prepare("mainnet");
  page.element("#ack").checked = false;
  await page.press("#send");
  page.element("#ack").checked = true;
  page.element("#phrase").value = "mainnet";
  await page.press("#send");
  assert.equal(page.wallet.sent.length, 0);
  page.element("#phrase").value = "MAINNET";
  await page.press("#send");
  assert.equal(page.wallet.sent.length, 2);
});

test("a wallet that moves to another account or chain cancels the prepared deployment", async (t) => {
  for (const change of [{ account: BOB }, { chain: CHAINS.mainnet }, { account: "" }]) {
    const page = await open(t);
    await page.prepare();
    assert.equal(page.element("#send").disabled, false);
    page.wallet.moveTo(change);
    assert.equal(page.element("#send").disabled, true);
    assert.equal(page.element("#gas").textContent, "");
    assert.match(page.result(), "chain" in change ? /不在所选网络/ : /账户已变化/);
    page.element("#send").disabled = false;
    await page.press("#send");
    assert.equal(page.wallet.sent.length, 0);
  }
});

test("a wallet without change events is still checked before every request", async (t) => {
  for (const change of [{ account: BOB }, { chain: CHAINS.mainnet }]) {
    const wallet = new Wallet();
    wallet.on = undefined;
    const page = await open(t, { wallet });
    await page.prepare();
    wallet.moveTo(change);
    await page.press("#send");
    assert.equal(wallet.sent.length, 0);
    assert.match(page.result(), "chain" in change ? /不在所选网络/ : /账户已变化/);
  }
});

test("a change during the first prompt stops the second, and a retry sends only the missing contract", async (t) => {
  for (const events of [true, false]) {
    const wallet = new Wallet();
    if (!events) wallet.on = undefined;
    const page = await open(t, { wallet });
    await page.prepare();
    wallet.onPrompt = (index) => { if (index === 0) wallet.moveTo({ chain: CHAINS.mainnet }); };
    await page.press("#send");
    assert.deepEqual(deployed(wallet), [`0xRwaixToken:${ALICE}`]);
    assert.match(page.result(), /^RwaixToken 0x1{64}\n/, "the first hash stays visible");
    await page.press("#connect");
    await page.press("#estimate");
    await page.press("#send");
    assert.deepEqual(deployed(wallet), [`0xRwaixToken:${ALICE}`, `0xRwaixDcnft:${ALICE}`]);
    assert.equal(page.result(), `RwaixToken 0x${"1".repeat(64)}\nRwaixDcnft 0x${"2".repeat(64)}`);
  }
});

test("a rejected signature keeps the first hash and needs a new estimate", async (t) => {
  const page = await open(t);
  await page.prepare();
  page.wallet.onPrompt = (index) => { if (index === 1) throw Object.assign(new Error("User rejected the request."), { code: 4001 }); };
  await page.press("#send");
  assert.equal(page.result(), `RwaixToken 0x${"1".repeat(64)}\nUser rejected the request.`);
  assert.equal(page.element("#send").disabled, true);
});

test("an estimate that finishes after the network was switched is discarded", async (t) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const page = await open(t, { delay: () => held });
  await page.press("#connect");
  const estimating = page.press("#estimate");
  await page.select("mainnet");
  release();
  await estimating;
  assert.equal(page.element("#send").disabled, true);
  assert.equal(page.element("#gas").textContent, "");
});

test("refusing the network switch or the connection leaves nothing to sign", async (t) => {
  const wallet = new Wallet();
  wallet.switchAllowed = false;
  const page = await open(t, { wallet });
  await page.prepare("sepolia");
  assert.match(page.element("#account").textContent, /wallet chain 31337$/);
  assert.equal(page.element("#send").disabled, true);
  assert.match(page.result(), /不在所选网络/);

  const rejecting = await open(t);
  rejecting.wallet.request = async () => { throw { code: 4001, message: "User rejected the request." }; };
  await rejecting.press("#connect");
  assert.equal(rejecting.result(), "User rejected the request.");
});
