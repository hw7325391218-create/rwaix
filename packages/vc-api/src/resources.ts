import type { LookupAddress } from "node:dns";
import dns from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { pipeline, type Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { VcApiError } from "./error.js";
import { vcApiSettings } from "./settings.js";

const MAX_RESOURCE_BYTES = 1_000_000;

const INTERNAL_ADDRESSES = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["224.0.0.0", 3],
] as const) {
  INTERNAL_ADDRESSES.addSubnet(net, prefix, "ipv4");
  // A NAT64 gateway reaches the same networks under this prefix.
  INTERNAL_ADDRESSES.addSubnet(`64:ff9b::${net}`, 96 + prefix, "ipv6");
}
for (const [net, prefix] of [["::", 127], ["64:ff9b:1::", 48], ["2002::", 16], ["fc00::", 7], ["fe80::", 9], ["ff00::", 8]] as const) {
  INTERNAL_ADDRESSES.addSubnet(net, prefix, "ipv6");
}

/** Ports of other protocols. Browsers and fetch refuse them too: https://fetch.spec.whatwg.org/#port-blocking */
const BLOCKED_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115,
  117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601,
  636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

const DECODERS: Record<string, () => Readable & NodeJS.WritableStream> = {
  gzip: createGunzip, "x-gzip": createGunzip, deflate: createInflate, br: createBrotliDecompress,
};

export interface PublicResource {
  /** Without parameters such as the charset, and empty if the server names none. */
  mediaType: string;
  /** The decoded body. Reading past the size limit fails. */
  body: AsyncIterable<Uint8Array>;
}

/**
 * Loopback, private, link-local and multicast addresses are refused. 198.18.0.0/15 stays allowed
 * because local DNS proxies use it for public names.
 */
async function publicAddresses(host: string, name: string): Promise<LookupAddress[]> {
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await dns.lookup(host, { all: true });
  if (addresses.some(({ address, family }) => INTERNAL_ADDRESSES.check(address, family === 6 ? "ipv6" : "ipv4"))) {
    throw new VcApiError(400, `${name} host is not public`);
  }
  return addresses;
}

async function* limited(body: Readable, name: string): AsyncGenerator<Uint8Array> {
  let size = 0;
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_RESOURCE_BYTES) throw new VcApiError(400, `${name} is too large`);
    yield chunk;
  }
}

/** What the settings allow. A cached resource has to pass this as well. */
export function assertFetchAllowed(url: string, name: string): void {
  const { fetch, fetchOrigins } = vcApiSettings();
  if (!url.startsWith("https://")) throw new VcApiError(400, `${name} id must be https`);
  if (!fetch) throw new VcApiError(400, `${name} cannot be checked, because this server does not fetch`);
  if (fetchOrigins && !fetchOrigins.has(new URL(url).origin)) throw new VcApiError(400, `${name} origin is not allowed`);
}

/** Opens a resource that a caller named. `name` is what error messages call it. */
export async function openPublicResource(url: string, name: string, signal: AbortSignal, accept = "*/*"): Promise<PublicResource> {
  assertFetchAllowed(url, name);
  const target = new URL(url);
  if (target.username || target.password) throw new VcApiError(400, `${name} id must not contain a password`);
  if (BLOCKED_PORTS.has(Number(target.port || 443))) throw new VcApiError(400, `${name} port is not allowed`);
  const addresses = await publicAddresses(target.hostname.replace(/^\[|\]$/g, ""), name);
  const message = await new Promise<IncomingMessage>((resolve, reject) => {
    https.get(target, {
      agent: false,
      signal,
      headers: { accept, "accept-encoding": "identity", "user-agent": "node" },
      // Connect to the addresses that were checked. A second DNS query could give a different answer.
      // Answer later, like DNS does. If the connection fails at once, the request has to be listening for errors by then.
      lookup: (_host, options, callback) => setImmediate(() => {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      }),
    }, resolve).on("error", reject)
      // An unwanted protocol switch ends the request without a response or an error.
      .on("close", () => reject(new VcApiError(400, `${name} gave no usable answer`)));
  });
  const status = message.statusCode ?? 0;
  const encoding = (message.headers["content-encoding"] ?? "identity").trim().toLowerCase();
  const decoder = Object.hasOwn(DECODERS, encoding) ? DECODERS[encoding]!() : undefined;
  // Redirects are not followed, because their target was not checked.
  if (status < 200 || status > 299 || (!decoder && encoding !== "identity")) {
    message.destroy();
    throw new VcApiError(400, status < 200 || status > 299 ? `${name} returned ${status}` : `${name} has an unknown encoding`);
  }
  const body = decoder ? pipeline(message, decoder, () => undefined) as unknown as Readable : message;
  return { mediaType: mediaTypeOf(message.headers["content-type"]), body: limited(body, name) };
}

/** The type and subtype, which are the parts to compare. */
export function mediaTypeOf(value: string | undefined): string {
  return (value ?? "").split(";")[0]!.trim().toLowerCase();
}
