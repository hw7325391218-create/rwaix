import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

const MAX_CLIENTS = 10_000;

/** The requests each client may still send. Least recently seen clients come first. */
const allowances = new Map<string, { left: number; at: number }>();

/**
 * Returns how many seconds the client has to wait, or 0 if the request may proceed. An allowance refills
 * steadily, and a client that was idle for a minute can use all of it at once.
 */
export function secondsToWait(client: string, perMinute: number, now = performance.now()): number {
  const known = allowances.get(client);
  const left = known ? Math.min(perMinute, known.left + ((now - known.at) * perMinute) / 60_000) : perMinute;
  const allowed = left >= 1;
  allowances.delete(client);
  allowances.set(client, { left: allowed ? left - 1 : left, at: now });
  if (allowances.size > MAX_CLIENTS) allowances.delete(allowances.keys().next().value!);
  return allowed ? 0 : Math.ceil(((1 - left) * 60) / perMinute);
}

/** The address to count requests by. One client usually controls a whole /64 network of IPv6 addresses. */
export function clientOf(request: IncomingMessage, header: string | undefined): string {
  // Only a header that the proxy always overwrites is safe here. Callers can send any other one themselves.
  const forwarded = header === undefined ? undefined : request.headers[header];
  const address = typeof forwarded === "string" && isIP(forwarded.trim()) ? forwarded.trim() : request.socket.remoteAddress ?? "";
  if (isIP(address) !== 6) return address;
  const mapped = /^::ffff:([\d.]+)$/i.exec(address);
  if (mapped) return mapped[1]!;
  const [head = "", tail] = address.split("%")[0]!.split("::");
  const groups = head === "" ? [] : head.split(":");
  if (tail !== undefined) {
    const rest = tail === "" ? [] : tail.split(":");
    groups.push(...Array<string>(Math.max(0, 8 - groups.length - rest.length)).fill("0"), ...rest);
  }
  return `${groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(":")}::/64`;
}
