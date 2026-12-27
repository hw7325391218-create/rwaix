// Ties a prepared deployment to the wallet account and network it was prepared for.
// No DOM access, so the rules can be tested without a browser.

/** The wallet no longer matches the prepared deployment. `reason` is "account", "chain" or "session". */
export class WalletChangedError extends Error {
  constructor(reason) {
    super(`wallet ${reason} changed`);
    this.reason = reason;
  }
}

/** What the wallet reports now, without prompting. `account` is "" when the page is not connected. */
export async function readWallet(wallet) {
  const [accounts, chainId] = await Promise.all([
    wallet.request({ method: "eth_accounts" }),
    wallet.request({ method: "eth_chainId" }),
  ]);
  return { account: accounts?.[0] ?? "", chainId: Number(chainId) };
}

export function sameAccount(a, b) {
  return a.toLowerCase() === b.toLowerCase();
}

export async function assertWallet(wallet, session) {
  const current = await readWallet(wallet);
  if (!session.account || !sameAccount(current.account, session.account)) throw new WalletChangedError("account");
  if (current.chainId !== session.chainId) throw new WalletChangedError("chain");
}

/**
 * Ask the wallet for one deployment at a time. The wallet can change while its own prompt is open,
 * so check it before every request, and name the chain so that the wallet refuses a mismatch too.
 */
export async function requestDeployments(wallet, session, deployments, { isCurrent, onHash }) {
  for (const { name, data } of deployments) {
    await assertWallet(wallet, session);
    if (!isCurrent()) throw new WalletChangedError("session");
    const hash = await wallet.request({
      method: "eth_sendTransaction",
      params: [{ from: session.account, data, chainId: `0x${session.chainId.toString(16)}` }],
    });
    onHash(name, hash);
  }
}
