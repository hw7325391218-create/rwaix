import { decodeBitstring, getBit } from "@rwaix/status-list";
import { VcApiError } from "./error.js";
import { openPublicResource } from "./resources.js";
import { MAX_STATUS_ENTRIES, type StatusEntry } from "./statements.js";

type Json = Record<string, unknown>;

const ENTRY_TYPE = "https://www.w3.org/ns/credentials/status#BitstringStatusListEntry";
/** A set bit in a list with one of these purposes means that the credential must not be relied on. */
const PURPOSES = ["revocation", "suspension"];

interface StatusList {
  issuer: string | undefined;
  purposes: unknown[];
  bits: Uint8Array;
}

interface Bit {
  issuer: string;
  purpose: string;
  index: number;
}

function invalid(message: string): never {
  throw new VcApiError(400, message);
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const hasType = (value: Json, type: string): boolean => [value.type].flat().includes(type);

export function issuerOf(credential: Json): string | undefined {
  const id = isObject(credential.issuer) ? credential.issuer.id : credential.issuer;
  return typeof id === "string" ? id : undefined;
}

/** Fetches a list. `verify` has to check that the issuer named in it signed it, and that it is current. */
async function readList(url: string, verify: (list: Json) => Promise<void>, signal: AbortSignal): Promise<StatusList> {
  const { body } = await openPublicResource(url, "status list", signal, "application/vc, application/ld+json;q=0.9, application/json;q=0.8");
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) chunks.push(chunk);
  let list: unknown;
  try {
    list = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    invalid("status list is not JSON");
  }
  if (!isObject(list) || !hasType(list, "BitstringStatusListCredential")) invalid("status list is not a BitstringStatusListCredential");
  // This context protects the names that are read below. With others, a different credential of the issuer could look like a list.
  if ([list["@context"]].flat()[0] !== "https://www.w3.org/ns/credentials/v2") invalid("status list does not use the VC 2.0 context");
  // Without an id under this name, whoever serves the list could answer with another one of the same issuer.
  if (list.id !== url) invalid("status list does not have its URL as id");
  await verify(list);
  const subject = list.credentialSubject;
  if (!isObject(subject) || !hasType(subject, "BitstringStatusList")) invalid("status list has no BitstringStatusList");
  let bits: Uint8Array;
  try {
    bits = decodeBitstring(subject.encodedList as string);
  } catch {
    invalid("status list cannot be decoded");
  }
  return { issuer: issuerOf(list), purposes: [subject.statusPurpose].flat(), bits };
}

/** The bits of one list that must not be set. */
async function assertUnset(url: string, wanted: Bit[], verify: (list: Json) => Promise<void>, signal: AbortSignal): Promise<void> {
  const list = await readList(url, verify, signal);
  for (const { issuer, purpose, index } of wanted) {
    if (list.issuer !== issuer) invalid("status list has a different issuer");
    if (!list.purposes.includes(purpose)) invalid("status list has a different purpose");
    if (index >= list.bits.length * 8) invalid("credentialStatus index is outside the status list");
    if (getBit(list.bits, index) !== 0) invalid(purpose === "revocation" ? "credential is revoked" : "credential is suspended");
  }
}

/**
 * Checks status entries against their published lists, following W3C Bitstring Status List 1.0. An entry that cannot
 * be checked is an error, so an unknown status never counts as a good one. The issuer of a credential has to be the
 * issuer of its list as well. Otherwise anyone's list could clear a credential.
 */
export async function assertStatus(entries: StatusEntry[], verify: (list: Json) => Promise<void>): Promise<void> {
  if (entries.length === 0) return;
  if (entries.length > MAX_STATUS_ENTRIES) invalid("too many credentialStatus entries");
  const lists = new Map<string, Bit[]>();
  for (const entry of entries) {
    if (!entry.type.includes(ENTRY_TYPE)) invalid("credentialStatus type is not supported");
    const [issuer, purpose, index, url] = [entry.issuer, entry.statusPurpose, entry.statusListIndex, entry.statusListCredential]
      .map((values) => (values.length === 1 ? values[0]! : invalid("credentialStatus needs exactly one purpose, index and list"))) as [string, string, string, string];
    if (!PURPOSES.includes(purpose) || (entry.statusSize[0] ?? "1") !== "1" || entry.statusSize.length > 1) invalid("credentialStatus purpose is not supported");
    if (!/^(0|[1-9]\d{0,14})$/.test(index)) invalid("credentialStatus index is invalid");
    lists.set(url, [...lists.get(url) ?? [], { issuer, purpose, index: Number(index) }]);
  }
  const signal = AbortSignal.timeout(15_000);
  // A decoded list takes up to 16 MiB, so each one is finished and released before the next one is fetched.
  for (const [url, wanted] of lists) await assertUnset(url, wanted, verify, signal);
}
