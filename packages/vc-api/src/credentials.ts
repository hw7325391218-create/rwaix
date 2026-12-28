import { createHash } from "node:crypto";
import { DataIntegrityProof } from "@digitalbazaar/data-integrity";
import { cryptosuite as ecdsaRdfc2019 } from "@digitalbazaar/ecdsa-rdfc-2019-cryptosuite";
import { cryptosuite as eddsaRdfc2022 } from "@digitalbazaar/eddsa-rdfc-2022-cryptosuite";
import { CredentialIssuancePurpose, issue, verify, verifyCredential, type VerificationResult } from "@digitalbazaar/vc";
import jsonld from "jsonld";
import jsigs from "jsonld-signatures";
import { DocumentContexts } from "./contexts.js";
import { VcApiError } from "./error.js";
import { runIsolated } from "./isolate.js";
import { documentLoader } from "./loader.js";
import { isPublicTestIssuer, loadIssuers, type IssuerProfile } from "./keys.js";
import { vcApiSettings } from "./settings.js";
import { assertKnownNames, judgeStatements, type StatusEntry } from "./statements.js";
import { assertStatus, issuerOf } from "./status.js";
import { assertProcessable, prepareCredential } from "./validate.js";

// jsonld uses text from requests as keys of ordinary objects. The checks below refuse the keys that would reach the
// prototype of all objects. This makes sure that one they miss breaks a single request and not every later one.
Object.preventExtensions(Object.prototype);

const { AssertionProofPurpose, AuthenticationProofPurpose } = jsigs.purposes;

type Json = Record<string, unknown>;
type Canonize = (input: object, options?: Record<string, unknown>) => Promise<string>;
type Proof = Record<string, unknown>;

/**
 * How far a verification goes. "proofs" is what the W3C endpoints do. "statements" also judges the signed dates and
 * leaves the status entries to the caller. "issuer" requires in addition that the issuer made every proof.
 */
type Rule = "proofs" | "statements" | "issuer";

/** JSON-LD work for one request. It needs no network, so it can run in a thread. */
export type Job =
  | { kind: "issue"; cryptosuite: IssuerProfile["cryptosuite"]; credential: Json }
  | { kind: "credential" | "presentation"; document: Json; options?: Json; rule: Rule };

interface VerifyDataInput {
  document: Record<string, unknown>;
  proof: Proof;
  proofSet?: Proof[];
  dataIntegrityProof: { createVerifyData(input: VerifyDataInput): Promise<Uint8Array> };
}

/** Hashes that one request may compute to label blank nodes, over all of its credentials and proofs. */
const MAX_HASHES = 10_000;
/** Checks for that request while orders of similar nodes are tried. rdf-canonize checks once every three orders. */
const MAX_ORDER_CHECKS = 333;
/** Characters in all statements of that request. A request itself has at most 2 MB. */
const MAX_CHARACTERS = 20_000_000;

function counter(max: number): () => void {
  let used = 0;
  return () => {
    used += 1;
    if (used > max) throw new VcApiError(400, "document has too many blank nodes that look the same");
  };
}

/**
 * Counts the characters in the statements that a part of an expanded document stands for, and refuses relative ids.
 * Each statement repeats the id of its node and the name of its graph, so 2 MB of JSON can stand for gigabytes.
 */
function countCharacters(item: Json, graph = 0): number {
  const length = (value: unknown) => (typeof value === "string" ? value.length : 0);
  // jsonld refuses relative ids too, and with the same words. But before that, it uses them as keys of ordinary objects,
  // and "__proto__" as a key would change every object in this process. It skips empty ids.
  if (typeof item["@id"] === "string" && /^[^:]+$/.test(item["@id"])) throw new VcApiError(400, "Safe mode validation error.");
  if ("@value" in item) return JSON.stringify(item["@value"]).length + length(item["@type"]) + length(item["@language"]);
  const id = length(item["@id"]);
  let characters = id;
  const add = (children: unknown, repeated: number, within = graph) => {
    for (const child of children as Json[]) characters += repeated + countCharacters(child, within);
  };
  for (const [key, value] of Object.entries(item)) {
    if (key === "@type") for (const type of value as string[]) characters += id + graph + type.length;
    else if (key === "@list") add(value, 2 * graph);
    else if (key === "@graph") add(value, 0, id);
    else if (key === "@included") add(value, 0);
    else if (key === "@reverse") for (const [property, children] of Object.entries(value as Json)) add(children, id + graph + property.length);
    else if (!key.startsWith("@")) add(value, id + graph + key.length);
  }
  return characters;
}

/**
 * Canonicalizes for one request. Both suites canonicalize alike, and all proofs in a set cover the same document
 * object, so each document is processed once per hash algorithm.
 *
 * Some blank-node graphs take RDFC-1.0 factorial time. The iteration limit of rdf-canonize starts again for every
 * graph in a request, and it misses the orders tried for nodes that already have labels. So count the work itself.
 */
function requestCanonize(signed: string[]): Canonize {
  const canonize = eddsaRdfc2022.canonize as Canonize;
  const countHash = counter(MAX_HASHES);
  const countOrders = counter(MAX_ORDER_CHECKS);
  let characters = 0;
  /** Expands a document as `canonize` does, and refuses it before anything turns it into statements that are too long. */
  const expandWithinLimit = async (input: object, options: Record<string, unknown>): Promise<object> => {
    const contextResolver = new DocumentContexts();
    const expanded = await jsonld.expand(input, { rdfDirection: "i18n-datatype", base: null, safe: true, ...options, contextResolver });
    for (const item of expanded) characters += countCharacters(item);
    if (characters > MAX_CHARACTERS) throw new VcApiError(400, "the statements of the document are too long");
    return expanded;
  };
  const forms = new WeakMap<object, Map<string, Promise<string>>>();
  return (input, options = {}) => {
    const algorithm = String(options.messageDigestAlgorithm ?? "SHA-256");
    const known = forms.get(input) ?? new Map<string, Promise<string>>();
    forms.set(input, known);
    const limited = {
      ...options,
      maxWorkFactor: Infinity,
      createMessageDigest() {
        countHash();
        const hash = createHash(algorithm);
        return { update(text: string) { hash.update(text); }, digest: () => hash.digest("hex") };
      },
      signal: {
        get aborted() {
          countOrders();
          return false;
        },
      },
    };
    const form = known.get(algorithm) ?? expandWithinLimit(input, options)
      .then((expanded) => canonize(expanded, { ...limited, skipExpansion: true }))
      .then((quads) => {
        signed.push(quads);
        return quads;
      });
    known.set(algorithm, form);
    return form;
  };
}

/** A chained proof also covers the proofs it names (VC Data Integrity 1.0, sections 4.4 and 4.5). */
function withPreviousProofs({ document, proof, proofSet = [] }: VerifyDataInput): Record<string, unknown> {
  if (proof.previousProof === undefined) return document;
  const ids: unknown[] = [proof.previousProof].flat();
  const previous = proofSet.filter((item) => item.id !== undefined && ids.includes(item.id)).map((item) => {
    // jsonld-signatures adds the document's context to each proof. The signed document does not have it.
    const { "@context": context, ...rest } = item;
    return context === document["@context"] ? rest : item;
  });
  return { ...document, proof: previous };
}

function hardened(suite: Record<string, unknown>, canonize: Canonize): Record<string, unknown> {
  const createVerifyData = suite.createVerifyData as ((input: VerifyDataInput) => Promise<Uint8Array>) | undefined;
  return {
    ...suite,
    canonize,
    createVerifyData(input: VerifyDataInput) {
      const secured = { ...input, document: withPreviousProofs(input) };
      return createVerifyData ? createVerifyData(secured) : input.dataIntegrityProof.createVerifyData(secured);
    },
  };
}

/** The suites for one request. They share its canonicalizer, and add what the proofs cover to `signed`. */
function requestSuites(signed: string[] = []): Record<IssuerProfile["cryptosuite"], Record<string, unknown>> {
  const canonize = requestCanonize(signed);
  return { "eddsa-rdfc-2022": hardened(eddsaRdfc2022, canonize), "ecdsa-rdfc-2019": hardened(ecdsaRdfc2019, canonize) };
}

function assertPreviousProofs(document: unknown): void {
  if (typeof document !== "object" || document === null) return;
  const proof = (document as { proof?: unknown }).proof;
  const proofs = Array.isArray(proof) ? proof : typeof proof === "object" && proof !== null ? [proof] : [];
  const ids = new Set<string>();
  for (const item of proofs) {
    if (typeof item === "object" && item !== null && typeof (item as { id?: unknown }).id === "string") {
      ids.add((item as { id: string }).id);
    }
  }
  for (const item of proofs) {
    if (typeof item !== "object" || item === null || !("previousProof" in item)) continue;
    const previous = (item as { previousProof?: unknown }).previousProof;
    const refs = typeof previous === "string" ? [previous] : Array.isArray(previous) ? previous : null;
    if (!refs || refs.some((ref) => typeof ref !== "string" || !ids.has(ref))) {
      throw new VcApiError(400, "previousProof does not identify another proof");
    }
  }
}

/**
 * jsonld-signatures reports a proof set as verified when any one proof verifies. This API returns a
 * single answer, so every proof it can check has to verify, and so does every proof they refer to.
 * Proofs that use another cryptosuite or purpose are not checked.
 */
function assertEveryProof(result: VerificationResult): void {
  const results = result.results ?? [];
  if (results.some((item) => !item.verified)) throw new VcApiError(400, "a proof on the document did not verify");
  const verified = new Set(results.map((item) => item.proof?.id));
  for (const { proof } of results) {
    if (proof?.previousProof === undefined) continue;
    if ([proof.previousProof].flat().some((id) => !verified.has(id))) {
      throw new VcApiError(400, "previousProof identifies a proof that was not verified");
    }
  }
}

function verificationSuites(signed: string[]): DataIntegrityProof[] {
  return Object.values(requestSuites(signed)).map((cryptosuite) => new DataIntegrityProof({ cryptosuite }));
}

/** Lets the library accept a status. The caller checks the entries that these functions return. */
const statusFollows = (rule: Rule) => (rule === "proofs" ? {} : { checkStatus: async () => ({ verified: true }) });

function purposeFor(options: Record<string, unknown> | undefined): InstanceType<typeof AssertionProofPurpose> | InstanceType<typeof AuthenticationProofPurpose> {
  if (options && (options.challenge != null || options.domain != null)) {
    return new AuthenticationProofPurpose({
      challenge: typeof options.challenge === "string" ? options.challenge : undefined,
      domain: typeof options.domain === "string" ? options.domain : undefined,
    });
  }
  return new AssertionProofPurpose();
}

function failure(error: unknown): never {
  if (error instanceof VcApiError) throw error;
  const message = error instanceof Error ? error.message : "verification failed";
  throw new VcApiError(400, message);
}

async function sign(profile: IssuerProfile, prepared: Json): Promise<Json> {
  try {
    return await issue({
      credential: prepared,
      suite: new DataIntegrityProof({ signer: profile.signer, cryptosuite: requestSuites()[profile.cryptosuite] }),
      documentLoader,
    });
  } catch (error) {
    failure(error);
  }
}

async function verifyCredentialProofs(document: Json, options: Json | undefined, rule: Rule): Promise<StatusEntry[]> {
  const signed: string[] = [];
  try {
    const result = await verifyCredential({
      credential: document,
      suite: verificationSuites(signed),
      documentLoader,
      purpose: rule === "issuer" ? new CredentialIssuancePurpose() : purposeFor(options),
      ...statusFollows(rule),
    });
    if (!result.verified) {
      const error = result.error ?? new Error("proof verification failed");
      // The library wraps the reason. The W3C endpoints keep returning the outer text.
      failure(rule === "issuer" ? (error as { errors?: unknown[] }).errors?.[0] ?? error : error);
    }
    assertPreviousProofs(document);
    assertEveryProof(result);
  } catch (error) {
    failure(error);
  }
  return rule === "proofs" ? [] : judgeStatements(signed);
}

async function verifyPresentationProofs(document: Json, options: Json | undefined, rule: Rule): Promise<StatusEntry[]> {
  const signed: string[] = [];
  const challenge = typeof options?.challenge === "string" ? options.challenge : undefined;
  const domain = typeof options?.domain === "string" ? options.domain : undefined;
  try {
    const result = await verify({
      presentation: document,
      suite: verificationSuites(signed),
      documentLoader,
      challenge,
      domain,
      purpose: new AssertionProofPurpose(),
      ...statusFollows(rule),
    });
    if (!result.verified) failure(result.error ?? new Error("presentation verification failed"));
    for (const item of [result.presentationResult, ...(result.credentialResults ?? [])]) {
      if (item) assertEveryProof(item);
    }
  } catch (error) {
    failure(error);
  }
  return rule === "proofs" ? [] : judgeStatements(signed);
}

export async function runJob(job: Job): Promise<unknown> {
  if (job.kind === "issue") {
    const issuers = await loadIssuers();
    return sign(job.cryptosuite === "ecdsa-rdfc-2019" ? issuers.ecdsa : issuers.eddsa, job.credential);
  }
  const verifyProofs = job.kind === "credential" ? verifyCredentialProofs : verifyPresentationProofs;
  return verifyProofs(job.document, job.options, job.rule);
}

function run(job: Job): Promise<unknown> {
  const { workerTimeoutMs } = vcApiSettings();
  return workerTimeoutMs === undefined ? runJob(job) : runIsolated(job, workerTimeoutMs);
}

async function verifyDocument(kind: "credential" | "presentation", document: Json, options: Json | undefined, rule: Rule): Promise<void> {
  assertProcessable(document);
  await assertStatus(await run({ kind, document, options, rule }) as StatusEntry[], async (list) => {
    assertProcessable(list);
    const entries = await run({ kind: "credential", document: list, rule: "issuer" }) as StatusEntry[];
    if (entries.length > 0) throw new VcApiError(400, "status list has a status of its own");
  });
}

export async function issueCredential(profile: IssuerProfile, credential: unknown): Promise<Json> {
  return sign(profile, await prepareCredential(credential, profile.did));
}

function assertObject(value: unknown): asserts value is Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new VcApiError(400, "verifiableCredential must be an object");
  }
}

export async function verifyCredentialDocument(verifiableCredential: unknown, options?: Json): Promise<void> {
  assertObject(verifiableCredential);
  await verifyDocument("credential", verifiableCredential, options, vcApiSettings().checkStatus ? "statements" : "proofs");
}

export async function verifyPresentationDocument(verifiablePresentation: unknown, options?: Json): Promise<void> {
  if (typeof verifiablePresentation !== "object" || verifiablePresentation === null) {
    throw new VcApiError(400, "verifiablePresentation must be an object");
  }
  await verifyDocument("presentation", verifiablePresentation as Json, options, vcApiSettings().checkStatus ? "statements" : "proofs");
}

/**
 * Answers who issued a credential, which the W3C endpoints do not. The issuer named in the credential must have made
 * every proof and must be on the trust list, if there is one. Signed dates, the status and the contexts count as well.
 */
export async function verifyIssuedCredential(verifiableCredential: unknown, knownContext?: unknown): Promise<{ issuer: string; issuerTrusted: boolean }> {
  assertObject(verifiableCredential);
  const issuer = issuerOf(verifiableCredential);
  if (issuer === undefined) throw new VcApiError(400, "issuer must be a URL or an object with an id");
  const { trustedIssuers } = vcApiSettings();
  if (trustedIssuers && !trustedIssuers.has(issuer)) throw new VcApiError(400, "issuer is not on the trust list");
  if (!trustedIssuers && isPublicTestIssuer(issuer)) throw new VcApiError(400, "issuer uses a public test key, so anyone can sign as this issuer");
  await verifyDocument("credential", verifiableCredential, undefined, "issuer");
  assertKnownNames(verifiableCredential, knownContext);
  return { issuer, issuerTrusted: trustedIssuers !== undefined };
}

export async function issueWithSuite(cryptosuite: IssuerProfile["cryptosuite"], credential: unknown): Promise<Json> {
  const issuers = await loadIssuers();
  const profile = cryptosuite === "ecdsa-rdfc-2019" ? issuers.ecdsa : issuers.eddsa;
  const prepared = await prepareCredential(credential, profile.did);
  return await run({ kind: "issue", cryptosuite, credential: prepared }) as Json;
}
