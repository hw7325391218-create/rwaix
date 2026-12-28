import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { issueWithSuite, verifyCredentialDocument, verifyIssuedCredential, verifyPresentationDocument } from "./credentials.js";
import { VcApiError } from "./error.js";
import { loadIssuers } from "./keys.js";
import { clientOf, secondsToWait } from "./limits.js";
import { assertIssuerGuarded, vcApiSettings } from "./settings.js";

export interface VcApiServer {
  server: ReturnType<typeof createServer>;
  host: string;
  port: number;
  eddsaDid: string;
  ecdsaDid: string;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(payload);
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export async function readRequestBody(request: IncomingMessage): Promise<string> {
  function tooLarge(): never {
    request.resume();
    throw new VcApiError(413, "request body is too large");
  }
  if (Number(request.headers["content-length"]) > MAX_BODY_BYTES) tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket open long enough to send the error on a chunked overflow.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) tooLarge();
    chunks.push(chunk);
  }
  try {
    // Lenient decoding would replace bad bytes, and the API would then sign text the client never sent.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size));
  } catch {
    throw new VcApiError(400, "request body is not valid UTF-8");
  }
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const text = await readRequestBody(request);
  if (text.length === 0) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new VcApiError(400, "invalid JSON");
  }
}

export function vcApiPath(pathname: string): string | undefined {
  if (pathname === "/vc-api" || pathname.startsWith("/vc-api/")) {
    const rest = pathname.slice("/vc-api".length);
    return rest.length === 0 ? "/" : rest;
  }
  if (pathname.startsWith("/credentials/") || pathname.startsWith("/presentations/") || pathname.startsWith("/ecdsa/")) {
    return pathname;
  }
  return undefined;
}

function hasToken(request: IncomingMessage, token: string): boolean {
  const given = /^Bearer +(\S+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? "";
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(given), digest(token));
}

export async function handleVcApi(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const url = URL.parse(request.url ?? "/", "http://127.0.0.1");
  if (!url) {
    send(response, 400, { verified: false, errors: ["invalid URL"] });
    return true;
  }
  const path = vcApiPath(url.pathname);
  if (!path) return false;
  if (request.method !== "POST") {
    send(response, 404, { verified: false, errors: ["not found"] });
    return true;
  }
  try {
    const { issueToken, requestsPerMinute, clientAddressHeader } = vcApiSettings();
    const seconds = requestsPerMinute === undefined ? 0 : secondsToWait(clientOf(request, clientAddressHeader), requestsPerMinute);
    if (seconds > 0) {
      response.setHeader("retry-after", String(seconds));
      throw new VcApiError(429, "too many requests");
    }
    const issuing = path === "/credentials/issue" || path === "/ecdsa/credentials/issue";
    if (issuing && issueToken !== undefined && !hasToken(request, issueToken)) {
      response.setHeader("www-authenticate", "Bearer");
      throw new VcApiError(401, "issuing requires a token");
    }
    const body = await readJson(request);
    const record = typeof body === "object" && body !== null ? body as Record<string, unknown> : {};
    const options = typeof record.options === "object" && record.options !== null ? record.options as Record<string, unknown> : undefined;
    if (issuing) {
      const cryptosuite = path.startsWith("/ecdsa/") ? "ecdsa-rdfc-2019" : "eddsa-rdfc-2022";
      const verifiableCredential = await issueWithSuite(cryptosuite, record.credential);
      send(response, 200, { verifiableCredential });
      return true;
    }
    if (path === "/credentials/verify") {
      await verifyCredentialDocument(record.verifiableCredential, options);
      send(response, 200, { verified: true });
      return true;
    }
    if (path === "/trusted/credentials/verify") {
      // Ignoring these would look like a successful check.
      if (options?.challenge != null || options?.domain != null) throw new VcApiError(400, "challenge and domain are not checked here");
      const answer = await verifyIssuedCredential(record.verifiableCredential, options?.knownContext);
      send(response, 200, { verified: true, ...answer });
      return true;
    }
    if (path === "/presentations/verify") {
      await verifyPresentationDocument(record.verifiablePresentation, options);
      send(response, 200, { verified: true });
      return true;
    }
    send(response, 404, { verified: false, errors: ["not found"] });
  } catch (error) {
    const status = error instanceof VcApiError ? error.status : 400;
    if (status === 413) response.setHeader("connection", "close");
    const message = error instanceof VcApiError ? error.message : "request failed";
    send(response, status, { verified: false, errors: [message] });
  }
  return true;
}

export async function startVcApi(options?: { host?: string; port?: number }): Promise<VcApiServer> {
  const host = options?.host ?? "127.0.0.1";
  const port = options?.port ?? Number(process.env.VC_API_PORT ?? 0);
  assertIssuerGuarded(host);
  const issuers = await loadIssuers();
  const server = createServer({ headersTimeout: 15_000, requestTimeout: 60_000 }, (request, response) => {
    handleVcApi(request, response).then((handled) => {
      if (!handled) send(response, 404, { verified: false, errors: ["not found"] });
    }).catch(() => { response.destroy(); });
  });
  server.listen(port, host);
  await once(server, "listening");
  const address = server.address();
  const bound = typeof address === "object" && address ? address.port : port;
  return { server, host, port: bound, eddsaDid: issuers.eddsa.did, ecdsaDid: issuers.ecdsa.did };
}
