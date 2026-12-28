import dns from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import { base58btc } from "@rwaix/identity";

const VC_V1 = "https://www.w3.org/2018/credentials/v1";
const VC_V2 = "https://www.w3.org/ns/credentials/v2";
const DATE_TIME = /^-?([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T(([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?|(24:00:00(\.0+)?))(Z|(\+|-)((0[0-9]|1[0-3]):[0-5][0-9]|14:00))$/;
const LANGUAGE_KEYS = new Set(["@value", "@language", "@direction"]);
const TYPED_PROPERTIES = ["credentialStatus", "termsOfUse", "evidence", "refreshService", "credentialSchema"] as const;

export class VcApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** JSON values in one document, counted once more for each proof that signs a different document. */
const MAX_VALUES = 5_000;
const MAX_DEPTH = 100;
const MAX_PROOFS = 64;
/** Decoding base58 takes quadratic time. The longest signature these suites use has 133 characters. */
const MAX_PROOF_VALUE = 1_000;
/** Contexts in one document, and the values in them. jsonld keeps up to 100 processed contexts in memory. */
const MAX_CONTEXTS = 128;
const MAX_CONTEXT_VALUES = 1_000;
/**
 * A context inside a term definition is applied at every use of the term, and jsonld copies all known terms each time.
 * Published contexts have such definitions too. So the size of all contexts counts once for every other value.
 */
const MAX_CONTEXT_WORK = 250_000;
/** What applying a context costs on top of its values. A published one brings its own terms. */
const INLINE_CONTEXT = 50;
const PUBLISHED_CONTEXT = 500;

/**
 * JSON-LD expansion and proof checking cost more than linear time in several dimensions, so a body
 * well under the byte limit could hold the event loop for minutes. Bound those dimensions first.
 */
export function assertProcessable(document: unknown): void {
  const pending: Array<[value: unknown, depth: number, inContext: boolean]> = [[document, 0, false]];
  let values = 0;
  let proofs = 0;
  let chained = 0;
  let contexts = 0;
  let contextValues = 0;
  let imports = 0;
  let scoped = 0;
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [value, depth, inContext] = next;
    if (typeof value !== "object" || value === null) continue;
    if (depth > MAX_DEPTH) throw new VcApiError(400, "document is nested too deeply");
    const entries = Object.entries(value);
    values += entries.length;
    if (inContext) contextValues += entries.length;
    if (values > MAX_VALUES) throw new VcApiError(400, "document has too many values");
    for (const [key, child] of entries) {
      const size = Array.isArray(child) ? child.length : 1;
      if (key === "@context") {
        contexts += size;
        const costs = [child].flat().map((item) => (typeof item === "string" ? PUBLISHED_CONTEXT : INLINE_CONTEXT));
        if (inContext) scoped = Math.max(scoped, costs.reduce((sum, cost) => sum + cost, 0));
      }
      if (key === "@import") imports += 1;
      if (key === "proof") proofs += size;
      if (key === "previousProof") chained += 1;
      if (key === "proofValue" && typeof child === "string" && child.length > MAX_PROOF_VALUE) throw new VcApiError(400, "proofValue is too long");
      pending.push([child, depth + 1, inContext || key === "@context"]);
    }
  }
  if (proofs > MAX_PROOFS) throw new VcApiError(400, "document has too many proofs");
  if (contexts + imports > MAX_CONTEXTS || contextValues > MAX_CONTEXT_VALUES) throw new VcApiError(400, "document has too many contexts");
  // A chained proof covers its own version of the document, which has to be processed separately.
  if (values * (1 + chained) > MAX_VALUES) throw new VcApiError(400, "document is too large for its proof chain");
  const applied = contextValues + scoped + (scoped > 0 && imports > 0 ? PUBLISHED_CONTEXT : 0);
  if ((values - contextValues) * applied * (1 + chained) > MAX_CONTEXT_WORK) {
    throw new VcApiError(400, "document is too large for its contexts");
  }
}

const MAX_RESOURCE_BYTES = 1_000_000;
const MAX_CACHE_ENTRIES = 64;
/** Every accepted way to write each resource's digest, so a check is a set lookup. */
const resourceCache = new Map<string, { digests: Set<string>; expires: number }>();
/** Multihash code and length for each algorithm that Subresource Integrity also names. */
const DIGESTS = [["sha256", sha256, 0x12, 32], ["sha384", sha384, 0x20, 48], ["sha512", sha512, 0x13, 64]] as const;

function isUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || /\s/.test(value)) return false;
  try {
    return new URL(value).protocol.length > 1;
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObjects(value: unknown, name: string): Record<string, unknown>[] {
  if (isPlainObject(value)) return [value];
  if (Array.isArray(value) && value.every(isPlainObject)) return value;
  throw new VcApiError(400, `${name} must be an object or an array of objects`);
}

function assertTypeValue(value: unknown, name: string): void {
  if (typeof value === "string" && value.length > 0) return;
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.length > 0)) return;
  throw new VcApiError(400, `${name} must be a string or an array of strings`);
}

function assertOptionalId(value: unknown, name: string): void {
  if (value === undefined) return;
  if (!isUrl(value)) throw new VcApiError(400, `${name} must be a single URL`);
}

function assertLanguageValue(value: unknown, name: string): void {
  if (typeof value === "string") return;
  if (Array.isArray(value)) {
    for (const item of value) assertLanguageValue(item, name);
    return;
  }
  if (!isPlainObject(value)) throw new VcApiError(400, `${name} must be a string or a language value`);
  if (!("@value" in value) || typeof value["@value"] !== "string") {
    throw new VcApiError(400, `${name} language value requires @value`);
  }
  for (const key of Object.keys(value)) {
    if (!LANGUAGE_KEYS.has(key)) throw new VcApiError(400, `${name} contains ${key}`);
  }
}

function walkNames(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) walkNames(item);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (key === "@context" || key === "proof") continue;
    if (key === "name" || key === "description") assertLanguageValue(child, key);
    else walkNames(child);
  }
}

const INTERNAL_ADDRESSES = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["224.0.0.0", 3],
] as const) INTERNAL_ADDRESSES.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) {
  INTERNAL_ADDRESSES.addSubnet(net, prefix, "ipv6");
}

/**
 * Refuse resources on loopback, private, link-local and multicast addresses. 198.18.0.0/15 stays
 * allowed because local DNS proxies use it for public names. fetch resolves the name again, so this
 * does not stop DNS rebinding. That needs an egress rule on the network.
 */
async function assertPublicHost(url: string): Promise<void> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map((item) => item.address);
  if (addresses.some((address) => INTERNAL_ADDRESSES.check(address, isIP(address) === 6 ? "ipv6" : "ipv4"))) {
    throw new VcApiError(400, "relatedResource host is not public");
  }
}

async function resourceDigests(url: string, signal: AbortSignal): Promise<Set<string>> {
  const cached = resourceCache.get(url);
  if (cached && cached.expires > Date.now()) return cached.digests;
  if (!url.startsWith("https://")) throw new VcApiError(400, "relatedResource id must be https");
  await assertPublicHost(url);
  const response = await fetch(url, { redirect: "error", signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw new VcApiError(400, `relatedResource returned ${response.status}`);
  }
  // Hash the decoded stream incrementally, including responses without Content-Length.
  const hashes = DIGESTS.map(([name, hash, code, length]) => ({ name, code, length, hash: hash.create() }));
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_RESOURCE_BYTES) throw new VcApiError(400, "relatedResource is too large");
      for (const { hash } of hashes) hash.update(chunk);
    }
  }
  const digests = new Set<string>();
  for (const { name, code, length, hash } of hashes) {
    const digest = hash.digest();
    const multihash = Buffer.from([code, length, ...digest]);
    digests.add(`${name}-${Buffer.from(digest).toString("base64")}`);
    digests.add(`u${multihash.toString("base64url")}`).add(`z${base58btc(multihash)}`);
    // The W3C data model suite writes SHA-256 without the multihash header.
    if (name === "sha256") digests.add(`u${Buffer.from(digest).toString("base64url")}`);
  }
  // Don't retain arbitrarily long URLs or the resource bodies themselves.
  if (url.length <= 4096) {
    resourceCache.set(url, { digests, expires: Date.now() + 300_000 });
    if (resourceCache.size > MAX_CACHE_ENTRIES) resourceCache.delete(resourceCache.keys().next().value!);
  }
  return digests;
}

async function assertRelatedResource(value: unknown): Promise<void> {
  const resources = asObjects(value, "relatedResource");
  if (resources.length > 16) throw new VcApiError(400, "too many related resources");
  const signal = AbortSignal.timeout(15_000);
  const seen = new Set<string>();
  for (const resource of resources) {
    if (!isUrl(resource.id)) throw new VcApiError(400, "relatedResource.id must be a URL");
    if (seen.has(resource.id)) throw new VcApiError(400, "relatedResource.id must be unique");
    seen.add(resource.id);
    if (resource.digestSRI === undefined && resource.digestMultibase === undefined) {
      throw new VcApiError(400, "relatedResource requires digestSRI or digestMultibase");
    }
    const digests = await resourceDigests(resource.id, signal);
    // Each property can list several digests. The issuer signs all of them, so all of them must match.
    const matches = (listed: unknown[]) => listed.length > 0 && listed.every((digest) => digests.has(digest as string));
    if (resource.digestSRI !== undefined && !(typeof resource.digestSRI === "string" && matches(resource.digestSRI.trim().split(/\s+/)))) {
      throw new VcApiError(400, "relatedResource digestSRI does not match");
    }
    if (resource.digestMultibase !== undefined && !matches([resource.digestMultibase].flat())) {
      throw new VcApiError(400, "relatedResource digestMultibase does not match");
    }
  }
}

export async function prepareCredential(input: unknown, issuerDid: string): Promise<Record<string, unknown>> {
  if (!isPlainObject(input)) throw new VcApiError(400, "credential must be an object");
  assertProcessable(input);
  const credential = structuredClone(input);
  delete credential.proof;
  const context = credential["@context"];
  if (!Array.isArray(context) || context.length === 0) throw new VcApiError(400, "@context must be an array");
  if (context[0] !== VC_V1 && context[0] !== VC_V2) throw new VcApiError(400, "@context must start with the VC base context");
  for (const item of context.slice(1)) {
    if (typeof item === "string") {
      if (!isUrl(item)) throw new VcApiError(400, "@context URL is invalid");
    } else if (!isPlainObject(item)) {
      throw new VcApiError(400, "@context values must be URLs or objects");
    }
  }
  assertTypeValue(credential.type, "type");
  const types = Array.isArray(credential.type) ? credential.type : [credential.type];
  if (!types.includes("VerifiableCredential")) throw new VcApiError(400, "type must include VerifiableCredential");
  if ("id" in credential) assertOptionalId(credential.id, "credential.id");
  if (!("issuer" in credential)) credential.issuer = issuerDid;
  else if (typeof credential.issuer === "string") {
    if (!isUrl(credential.issuer)) throw new VcApiError(400, "issuer must be a URL");
  } else if (isPlainObject(credential.issuer)) {
    if (credential.issuer.id === null || credential.issuer.id === undefined) {
      throw new VcApiError(400, "issuer.id is required");
    }
    if (!isUrl(credential.issuer.id)) throw new VcApiError(400, "issuer.id must be a URL");
  } else {
    throw new VcApiError(400, "issuer must be a URL or an object");
  }
  const subjects = Array.isArray(credential.credentialSubject) ? credential.credentialSubject : [credential.credentialSubject];
  for (const subject of subjects) {
    if (isPlainObject(subject) && "id" in subject) assertOptionalId(subject.id, "credentialSubject.id");
  }
  for (const property of ["validFrom", "validUntil"] as const) {
    const value = credential[property];
    if (property in credential && (typeof value !== "string" || !DATE_TIME.test(value))) {
      throw new VcApiError(400, `${property} must be an XML dateTimeStamp`);
    }
  }
  if (typeof credential.validFrom === "string" && typeof credential.validUntil === "string") {
    if (Date.parse(credential.validFrom) > Date.parse(credential.validUntil)) {
      throw new VcApiError(400, "validFrom must be the same as or earlier than validUntil");
    }
  }
  for (const property of TYPED_PROPERTIES) {
    if (!(property in credential)) continue;
    for (const entry of asObjects(credential[property], property)) {
      assertTypeValue(entry.type, `${property}.type`);
      if ("id" in entry) assertOptionalId(entry.id, `${property}.id`);
      if (property === "credentialSchema" && !isUrl(entry.id)) {
        throw new VcApiError(400, "credentialSchema.id must be a URL");
      }
    }
  }
  if ("relatedResource" in credential) await assertRelatedResource(credential.relatedResource);
  if (context[0] === VC_V2) walkNames(credential);
  return credential;
}
