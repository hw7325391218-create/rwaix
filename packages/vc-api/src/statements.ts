import { isDeepStrictEqual } from "node:util";
import { VcApiError } from "./error.js";

const CREDENTIALS = "https://www.w3.org/2018/credentials#";
const STATUS = "https://www.w3.org/ns/credentials/status#";
const EXPIRES = [`${CREDENTIALS}validUntil`, `${CREDENTIALS}expirationDate`, "https://w3id.org/security#expiration"];
const STARTS = [`${CREDENTIALS}validFrom`, `${CREDENTIALS}issuanceDate`];
/** The clock difference that @digitalbazaar/vc accepts as well. */
const CLOCK_SKEW_MS = 300_000;
export const MAX_STATUS_ENTRIES = 16;

export interface StatusEntry {
  /** Each property as it was signed. A valid entry has one value per property. */
  issuer: string[];
  type: string[];
  statusPurpose: string[];
  statusListIndex: string[];
  statusListCredential: string[];
  statusSize: string[];
}

/** Reads a canonical N-Quad. The object is an IRI, a blank node or the text of a literal. */
function readStatement(line: string) {
  const start = /^(\S+) <([^>]*)> (?:<([^>]*)> |(_:\S+) |")/.exec(line);
  if (start) {
    let end = start[0].length;
    let object = start[3] ?? start[4];
    if (object === undefined) {
      // One pattern for the whole text would exceed the stack if the text has millions of escapes.
      while (end < line.length && line[end] !== "\"") end += line[end] === "\\" ? 2 : 1;
      object = line.slice(start[0].length, end);
      // Its language or type ends at the next space.
      end = line.indexOf(" ", end) + 1;
    }
    const rest = /^(?:(\S+) )?\.$/.exec(line.slice(end));
    if (rest) return { subject: start[1]!, predicate: start[2]!, object, graph: rest[1] };
  }
  throw new VcApiError(400, "a signed statement cannot be read");
}

/**
 * Judges the statements that the proofs cover, refuses expired ones, and returns their status entries.
 *
 * A proof covers an RDF graph and not the JSON. A holder can rename a property, for example to its full IRI, and
 * the proof still verifies. A check of the JSON would then miss an expiry date or a revocation.
 */
export function judgeStatements(signed: readonly string[], now = Date.now()): StatusEntry[] {
  const entries = new Map<string, StatusEntry>();
  for (const text of signed) {
    let found = 0;
    const quads = text.split("\n").filter((line) => line.length > 0).map(readStatement);
    for (const { subject, predicate, object, graph } of quads) {
      // An unreadable date is neither before nor after now, so it is refused too.
      if (EXPIRES.includes(predicate) && !(Date.parse(object) + CLOCK_SKEW_MS >= now)) throw new VcApiError(400, "the credential or one of its proofs has expired");
      if (STARTS.includes(predicate) && !(Date.parse(object) - CLOCK_SKEW_MS <= now)) throw new VcApiError(400, "the credential is not valid yet");
      if (predicate !== `${CREDENTIALS}credentialStatus`) continue;
      // Each one takes a look at every statement below.
      found += 1;
      if (found > MAX_STATUS_ENTRIES) throw new VcApiError(400, "too many credentialStatus entries");
      const values = (node: string, name: string) => quads.filter((quad) => quad.graph === graph && quad.subject === node && quad.predicate === name).map((quad) => quad.object);
      const node = object.startsWith("_:") ? object : `<${object}>`;
      const entry = {
        issuer: values(subject, `${CREDENTIALS}issuer`),
        type: values(node, "http://www.w3.org/1999/02/22-rdf-syntax-ns#type"),
        statusPurpose: values(node, `${STATUS}statusPurpose`),
        statusListIndex: values(node, `${STATUS}statusListIndex`),
        statusListCredential: values(node, `${STATUS}statusListCredential`),
        statusSize: values(node, `${STATUS}statusSize`),
      };
      // A presentation covers the statements of its credentials once more.
      entries.set(JSON.stringify(entry), entry);
    }
  }
  return [...entries.values()];
}

const isPublished = (context: unknown): boolean => [context].flat().every((item) => typeof item === "string");

function assertNames(value: unknown): void {
  if (typeof value === "string" && value.startsWith("_:")) throw new VcApiError(400, "the credential shows the label of a blank node, which is not signed");
  if (typeof value !== "object" || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    if (key === "@context" && !isPublished(child)) throw new VcApiError(400, "a context inside the credential defines names of its own");
    assertNames(child);
  }
}

/**
 * Refuses names in the JSON whose meaning the caller does not know. A holder can add a context of their own, and the
 * proof still verifies. It can show a signed nickname as a role, or a role that nobody signed. The contexts that the
 * document loader knows by URL are fixed. Any other one has to be what the caller expects.
 */
export function assertKnownNames(credential: Record<string, unknown>, knownContext: unknown): void {
  const { "@context": context, ...content } = credential;
  if (knownContext === undefined && !isPublished(context)) {
    throw new VcApiError(400, "the credential defines names of its own, so options.knownContext has to say which @context you expect");
  }
  if (knownContext !== undefined && !isDeepStrictEqual([context].flat(), [knownContext].flat())) {
    throw new VcApiError(400, "@context differs from options.knownContext");
  }
  assertNames(content);
}
