import type { LookupAddress } from "node:dns";
import dns from "node:dns/promises";
import { once } from "node:events";
import http, { type RequestListener } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

const changed = new WeakMap<TestContext, Set<string>>();

/** Sets environment variables for one test. */
export function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
  const known = changed.get(t) ?? new Set();
  changed.set(t, known);
  for (const [name, value] of Object.entries(values)) {
    if (!known.has(name)) {
      const before = process.env[name];
      t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
      known.add(name);
    }
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

export function resolveTo(t: TestContext, ...addresses: string[]) {
  return t.mock.method(dns, "lookup", async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
}

/**
 * Sends outgoing HTTPS requests to a local server without TLS. Returns the URLs that were requested and the
 * addresses that the code handed to the sockets, which are the ones it would have connected to.
 */
export async function serve(t: TestContext, handler: RequestListener): Promise<{ urls: string[]; addresses: string[] }> {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const { port } = server.address() as AddressInfo;
  const seen = { urls: [] as string[], addresses: [] as string[] };
  t.mock.method(https, "get", (url: URL, options: https.RequestOptions, callback: (response: http.IncomingMessage) => void) => {
    seen.urls.push(url.href);
    return http.get({
      ...options, host: url.hostname, port, path: `${url.pathname}${url.search}`,
      lookup(host, settings, done) {
        options.lookup!(host, { ...settings, all: true }, (error, found) => {
          if (error) return done(error, []);
          seen.addresses.push(...(found as LookupAddress[]).map(({ address }) => address));
          return done(null, settings.all ? [{ address: "127.0.0.1", family: 4 }] : "127.0.0.1", 4);
        });
      },
    }, callback);
  });
  return seen;
}
