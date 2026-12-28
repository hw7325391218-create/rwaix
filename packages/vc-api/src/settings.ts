import { BlockList, isIP } from "node:net";

/**
 * Optional restrictions, read from the environment and described in docs/interop/README.md.
 * With none of them set, the W3C endpoints serve everyone.
 */
export interface VcApiSettings {
  /** Bearer token that a caller needs to have a credential signed. */
  issueToken?: string;
  /** The operator accepts that anyone who reaches the server can use its injected keys. */
  openIssuer: boolean;
  /** Issuers that the trusted endpoint accepts. */
  trustedIssuers?: ReadonlySet<string>;
  /** Whether related resources and status lists may be fetched, and from which origins. */
  fetch: boolean;
  fetchOrigins?: ReadonlySet<string>;
  /** Compare the media type of a related resource, not only its digests. */
  checkMediaType: boolean;
  /** Check credentialStatus on the W3C endpoints too. */
  checkStatus: boolean;
  /** Requests that one client may send in a minute. */
  requestsPerMinute?: number;
  /** Header in which a reverse proxy passes the address of the client. */
  clientAddressHeader?: string;
  /** Do the JSON-LD work in a thread, and end it after this time. */
  workerTimeoutMs?: number;
}

function read(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

function flag(name: string, byDefault: boolean): boolean {
  const value = read(name) ?? (byDefault ? "1" : "0");
  if (value !== "0" && value !== "1") throw new Error(`${name} must be 0 or 1`);
  return value === "1";
}

function integer(name: string, min: number, max: number): number | undefined {
  const value = read(name);
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return Number(value);
}

function list(name: string, valid: (item: string) => boolean, wanted: string): ReadonlySet<string> | undefined {
  const items = read(name)?.split(/[\s,]+/).filter((item) => item.length > 0);
  if (!items) return undefined;
  const wrong = items.find((item) => !valid(item));
  // A list with a typo must not turn into one that allows less, or more, than was meant.
  if (wrong !== undefined || items.length === 0) throw new Error(`${name} must be a list of ${wanted}${wrong === undefined ? "" : `, not ${wrong}`}`);
  return new Set(items);
}

export function vcApiSettings(): VcApiSettings {
  const issueToken = read("RWAIX_VC_ISSUE_TOKEN");
  // The value stays out of the message.
  if (issueToken !== undefined && !/^[\x21-\x7e]{32,}$/.test(issueToken)) {
    throw new Error("RWAIX_VC_ISSUE_TOKEN must have at least 32 ASCII characters and no spaces");
  }
  const clientAddressHeader = read("RWAIX_VC_CLIENT_ADDRESS_HEADER")?.toLowerCase();
  if (clientAddressHeader !== undefined && !/^[a-z0-9-]+$/.test(clientAddressHeader)) {
    throw new Error("RWAIX_VC_CLIENT_ADDRESS_HEADER must be the name of a header");
  }
  return {
    issueToken,
    openIssuer: flag("RWAIX_VC_OPEN_ISSUER", false),
    trustedIssuers: list("RWAIX_VC_TRUSTED_ISSUERS", (item) => /^did:[a-z0-9]+:[^#?]+$/.test(item), "DIDs"),
    fetch: flag("RWAIX_VC_FETCH", true),
    fetchOrigins: list("RWAIX_VC_FETCH_ORIGINS", (item) => item.startsWith("https://") && URL.parse(item)?.origin === item, "https origins such as https://www.w3.org"),
    checkMediaType: flag("RWAIX_VC_CHECK_MEDIA_TYPE", false),
    checkStatus: flag("RWAIX_VC_CHECK_STATUS", false),
    requestsPerMinute: integer("RWAIX_VC_REQUESTS_PER_MINUTE", 1, 1_000_000),
    clientAddressHeader,
    workerTimeoutMs: integer("RWAIX_VC_WORKER_TIMEOUT_MS", 1, 60_000),
  };
}

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

/**
 * An issuer with keys of its own vouches for what it signs, so it must not sign for everyone on a network.
 * This also refuses to start with a setting that cannot be read.
 */
export function assertIssuerGuarded(host: string): void {
  const { issueToken, openIssuer } = vcApiSettings();
  const injected = read("RWAIX_VC_EDDSA_SEED_HEX") ?? read("RWAIX_VC_ECDSA_KEY_HEX");
  if (injected === undefined || issueToken !== undefined || openIssuer) return;
  const kind = isIP(host);
  if (host === "localhost" || (kind !== 0 && LOOPBACK.check(host, kind === 6 ? "ipv6" : "ipv4"))) {
    console.warn("The VC-API signs with injected keys for every caller. Set RWAIX_VC_ISSUE_TOKEN before a proxy publishes it.");
    return;
  }
  throw new Error(
    `Refusing to sign with injected keys for everyone who can reach ${host}. ` +
    "Set RWAIX_VC_ISSUE_TOKEN, listen on 127.0.0.1, or set RWAIX_VC_OPEN_ISSUER=1 if an open issuer is intended.",
  );
}
