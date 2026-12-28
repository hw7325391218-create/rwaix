import { assertWallet, readWallet, requestDeployments, sameAccount } from "./wallet-guard.js";

// `epoch` changes whenever the network, account or chain does, so that slow requests can tell they are stale.
const state = { lang: "zh", network: "local", account: "", chainId: 0, session: null, init: null, gas: null, confirmed: false, epoch: 0 };

const NETWORKS = {
  local: { chainId: 31337, hex: "0x7a69" },
  sepolia: { chainId: 11155111, hex: "0xaa36a7" },
  mainnet: { chainId: 1, hex: "0x1" },
};

const CONTRACTS = ["RwaixToken", "RwaixDcnft"];
// Transaction hashes the wallet already returned. After a partial failure only the missing deployment is requested again.
const requested = new Map();

const CHANGED = {
  account: { zh: "钱包账户已变化。请重新连接，再重新估算。", en: "The wallet account changed. Connect again, then estimate again." },
  chain: { zh: "钱包不在所选网络上。请点击连接来切换网络，再重新估算。", en: "The wallet is not on the selected network. Press connect to switch, then estimate again." },
  session: { zh: "网络或钱包已变化。请重新估算。", en: "The network or the wallet changed. Estimate again." },
};

function text(node) {
  const value = node.dataset[state.lang];
  if (value) node.textContent = value;
}

function themeName() {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function paintThemeButton() {
  const button = document.querySelector("#theme");
  if (!button) return;
  const dark = themeName() === "dark";
  button.textContent = state.lang === "zh" ? (dark ? "浅色" : "深色") : (dark ? "Light" : "Dark");
  button.setAttribute("aria-pressed", dark ? "true" : "false");
}

function paintFlow() {
  const wallet = document.querySelector('#flow [data-step="wallet"]');
  const gas = document.querySelector('#flow [data-step="gas"]');
  wallet?.classList.toggle("is-ok", Boolean(state.account));
  gas?.classList.toggle("is-ok", Boolean(state.gas));
}

function applyLanguage() {
  document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
  document.querySelectorAll("[data-zh]").forEach(text);
  document.querySelector("#lang").textContent = state.lang === "zh" ? "English" : "中文";
  paintThemeButton();
  paintBanner();
  paintFlow();
}

try {
  if (localStorage.getItem("rwaix-theme") === "light") document.documentElement.dataset.theme = "light";
} catch {
  /* storage unavailable */
}

document.querySelector("#theme").addEventListener("click", () => {
  const next = themeName() === "dark" ? "light" : "dark";
  if (next === "light") document.documentElement.dataset.theme = "light";
  else delete document.documentElement.dataset.theme;
  try {
    localStorage.setItem("rwaix-theme", next);
  } catch {
    /* storage unavailable */
  }
  paintThemeButton();
});

document.querySelector("#lang").addEventListener("click", () => {
  state.lang = state.lang === "zh" ? "en" : "zh";
  applyLanguage();
});

function paintBanner() {
  const banner = document.querySelector("#network-banner");
  if (state.network === "mainnet") {
    banner.className = "banner-mainnet";
    banner.textContent = "MAINNET";
    return;
  }
  banner.className = "banner-test";
  banner.textContent = state.lang === "zh"
    ? `当前选择 ${state.network}。默认是本地测试。`
    : `Selected ${state.network}. The default is local/test.`;
}

function provider() {
  const injected = window.ethereum;
  if (!injected || typeof injected.request !== "function") return null;
  return injected;
}

function setResult(message) {
  document.querySelector("#result").textContent = message;
}

function describe(error) {
  return CHANGED[error?.reason]?.[state.lang] ?? error?.message ?? String(error);
}

/** Drop everything prepared for the previous network, account or chain. */
function invalidate() {
  state.epoch += 1;
  state.session = null;
  state.init = null;
  state.gas = null;
  state.confirmed = false;
  document.querySelector("#send").disabled = true;
  document.querySelector("#gas").textContent = "";
  paintFlow();
}

function setWallet({ account, chainId }) {
  if (sameAccount(account, state.account) && chainId === state.chainId) return;
  const reason = sameAccount(account, state.account) ? "chain" : "account";
  const prepared = Boolean(state.init);
  state.account = account;
  state.chainId = chainId;
  document.querySelector("#account").textContent = account ? `${account} · wallet chain ${chainId}` : "";
  invalidate();
  if (prepared) setResult(CHANGED[reason][state.lang]);
}

let watched;
function watch(wallet) {
  if (watched === wallet || typeof wallet.on !== "function") return;
  watched = wallet;
  wallet.on("accountsChanged", (accounts) => setWallet({ account: accounts?.[0] ?? "", chainId: state.chainId }));
  wallet.on("chainChanged", (chainId) => setWallet({ account: state.account, chainId: Number(chainId) }));
  wallet.on("disconnect", () => setWallet({ account: "", chainId: 0 }));
}

async function initCode(name, admin) {
  const response = await fetch(`/api/deploy/initcode?contract=${name}&admin=${admin}`);
  const body = await response.json();
  if (!response.ok) throw new Error(body.message || body.error || "bytecode");
  return body.initCode;
}

function requestKey(session, name) {
  return `${session.chainId}:${session.account.toLowerCase()}:${name}`;
}

function wei(gas, price) {
  return BigInt(gas) * BigInt(price);
}

document.querySelectorAll("#switch button").forEach((button) => {
  button.addEventListener("click", () => {
    state.network = button.dataset.net;
    invalidate();
    document.querySelectorAll("#switch button").forEach((item) => item.setAttribute("aria-pressed", item === button ? "true" : "false"));
    paintBanner();
    setResult("");
  });
});

document.querySelector("#connect").addEventListener("click", async () => {
  const wallet = provider();
  if (!wallet) {
    setResult(state.lang === "zh"
      ? "没有注入钱包。请使用 MetaMask、Rabby，或先用 WalletConnect 连到一个会注入 window.ethereum 的浏览器钱包。本页不接收私钥。"
      : "No injected wallet. Use MetaMask, Rabby, or a WalletConnect session that injects window.ethereum. This page does not accept a private key.");
    return;
  }
  try {
    watch(wallet);
    await wallet.request({ method: "eth_requestAccounts" });
    setWallet(await readWallet(wallet));
    const target = NETWORKS[state.network];
    if (state.chainId === target.chainId) return;
    await wallet.request({ method: "wallet_switchEthereumChain", params: [{ chainId: target.hex }] });
    setWallet(await readWallet(wallet));
  } catch (error) {
    setResult(describe(error));
  }
});

document.querySelector("#estimate").addEventListener("click", async () => {
  const wallet = provider();
  invalidate();
  const { epoch } = state;
  if (state.network === "mainnet") {
    const phrase = document.querySelector("#phrase").value.trim();
    const response = await fetch("/api/network/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmation: phrase }),
    });
    const body = await response.json();
    if (epoch !== state.epoch) return;
    state.confirmed = response.ok && body.ok === true && body.signsOnBehalf === false;
    if (!state.confirmed) {
      setResult(body.message || "MAINNET confirmation refused");
      return;
    }
  } else {
    state.confirmed = true;
  }
  if (!wallet || !state.account) {
    setResult(state.lang === "zh" ? "先连接钱包。未连接时不会签名。" : "Connect a wallet first. Nothing is signed before that.");
    return;
  }
  const session = { account: state.account, chainId: NETWORKS[state.network].chainId };
  const missing = CONTRACTS.filter((name) => !requested.has(requestKey(session, name)));
  if (missing.length === 0) {
    setResult(state.lang === "zh" ? "两个合约都已经从此账户请求部署。要重新开始，请刷新页面。" : "Both deployments were already requested from this account. Reload the page to start over.");
    return;
  }
  try {
    await assertWallet(wallet, session);
    const init = [];
    for (const name of missing) init.push({ name, data: await initCode(name, session.account) });
    const price = await wallet.request({ method: "eth_gasPrice" });
    const lines = [];
    let cost = 0n;
    for (const { name, data } of init) {
      const gas = await wallet.request({ method: "eth_estimateGas", params: [{ from: session.account, data }] });
      lines.push(`${name} gas ${BigInt(gas)}`);
      cost += wei(gas, price);
    }
    // The wallet may have moved while the estimate was running.
    await assertWallet(wallet, session);
    if (epoch !== state.epoch) return;
    state.session = session;
    state.init = init;
    state.gas = { price, cost };
    document.querySelector("#gas").textContent = [
      ...lines,
      `gas price wei ${BigInt(price)}`,
      `estimated cost wei ${cost}`,
      "no mint, no premine, no sale",
    ].join("\n");
    document.querySelector("#send").disabled = false;
    paintFlow();
  } catch (error) {
    if (epoch === state.epoch) setResult(describe(error));
  }
});

document.querySelector("#send").addEventListener("click", async () => {
  const wallet = provider();
  if (!wallet || !state.init || !state.gas || !state.confirmed || !document.querySelector("#ack").checked) {
    setResult(state.lang === "zh" ? "需要 gas 估算、确认框，以及主网上的 MAINNET。" : "Gas estimate, the acknowledgement, and MAINNET on mainnet are required.");
    return;
  }
  if (state.network === "mainnet" && document.querySelector("#phrase").value.trim() !== "MAINNET") {
    setResult("MAINNET");
    return;
  }
  const { epoch, session, init } = state;
  const hashes = () => CONTRACTS.map((name) => [name, requested.get(requestKey(session, name))])
    .filter(([, hash]) => hash).map(([name, hash]) => `${name} ${hash}`);
  // One estimate covers one round of requests. A second click must not deploy the contracts twice.
  document.querySelector("#send").disabled = true;
  let failure = [];
  try {
    await requestDeployments(wallet, session, init, {
      isCurrent: () => epoch === state.epoch,
      onHash(name, hash) {
        requested.set(requestKey(session, name), hash);
        setResult(hashes().join("\n"));
      },
    });
  } catch (error) {
    failure = [describe(error)];
  }
  if (epoch === state.epoch) invalidate();
  setResult([...hashes(), ...failure].join("\n"));
});

const server = await fetch("/api/network").then((response) => response.json());
document.querySelector("#server-network").textContent = `server ${server.name} chain ${server.chainId} optIn ${server.optIn} signsOnBehalf ${server.signsOnBehalf}`;
applyLanguage();
