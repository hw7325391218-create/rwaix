import { createHash } from "node:crypto";
import { DataIntegrityProof } from "@digitalbazaar/data-integrity";
import { cryptosuite as ecdsaRdfc2019 } from "@digitalbazaar/ecdsa-rdfc-2019-cryptosuite";
import { cryptosuite as eddsaRdfc2022 } from "@digitalbazaar/eddsa-rdfc-2022-cryptosuite";
import { issue, verify, verifyCredential, type VerificationResult } from "@digitalbazaar/vc";
import jsigs from "jsonld-signatures";
import { documentLoader } from "./loader.js";
import { loadIssuers, type IssuerProfile } from "./keys.js";
import { assertProcessable, prepareCredential, VcApiError } from "./validate.js";

const { AssertionProofPurpose, AuthenticationProofPurpose } = jsigs.purposes;

type Canonize = (input: object, options?: Record<string, unknown>) => Promise<string>;
type Proof = Record<string, unknown>;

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

function counter(max: number): () => void {
  let used = 0;
  return () => {
    used += 1;
    if (used > max) throw new VcApiError(400, "document has too many blank nodes that look the same");
  };
}

/**
 * Canonicalizes for one request. Both suites canonicalize alike, and all proofs in a set cover the same document
 * object, so each document is processed once per hash algorithm.
 *
 * Some blank-node graphs take RDFC-1.0 factorial time. The iteration limit of rdf-canonize starts again for every
 * graph in a request, and it misses the orders tried for nodes that already have labels. So count the work itself.
 */
function requestCanonize(): Canonize {
  const canonize = eddsaRdfc2022.canonize as Canonize;
  const countHash = counter(MAX_HASHES);
  const countOrders = counter(MAX_ORDER_CHECKS);
  const forms = new WeakMap<object, Map<string, Promise<string>>>();
  return (input, options = {}) => {
    const algorithm = String(options.messageDigestAlgorithm ?? "SHA-256");
    const known = forms.get(input) ?? new Map<string, Promise<string>>();
    forms.set(input, known);
    const form = known.get(algorithm) ?? canonize(input, {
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

/** The suites for one request. They share its canonicalizer. */
function requestSuites(): Record<IssuerProfile["cryptosuite"], Record<string, unknown>> {
  const canonize = requestCanonize();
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

function verificationSuites(): DataIntegrityProof[] {
  return Object.values(requestSuites()).map((cryptosuite) => new DataIntegrityProof({ cryptosuite }));
}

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

export async function issueCredential(profile: IssuerProfile, credential: unknown): Promise<Record<string, unknown>> {
  const prepared = await prepareCredential(credential, profile.did);
  try {
    const verifiableCredential = await issue({
      credential: prepared,
      suite: new DataIntegrityProof({ signer: profile.signer, cryptosuite: requestSuites()[profile.cryptosuite] }),
      documentLoader,
    });
    return verifiableCredential;
  } catch (error) {
    failure(error);
  }
}

export async function verifyCredentialDocument(verifiableCredential: unknown, options?: Record<string, unknown>): Promise<void> {
  if (typeof verifiableCredential !== "object" || verifiableCredential === null || Array.isArray(verifiableCredential)) {
    throw new VcApiError(400, "verifiableCredential must be an object");
  }
  assertProcessable(verifiableCredential);
  try {
    const result = await verifyCredential({
      credential: verifiableCredential,
      suite: verificationSuites(),
      documentLoader,
      purpose: purposeFor(options),
    });
    if (!result.verified) failure(result.error ?? new Error("proof verification failed"));
    assertPreviousProofs(verifiableCredential);
    assertEveryProof(result);
  } catch (error) {
    failure(error);
  }
}

export async function verifyPresentationDocument(verifiablePresentation: unknown, options?: Record<string, unknown>): Promise<void> {
  if (typeof verifiablePresentation !== "object" || verifiablePresentation === null) {
    throw new VcApiError(400, "verifiablePresentation must be an object");
  }
  assertProcessable(verifiablePresentation);
  const challenge = typeof options?.challenge === "string" ? options.challenge : undefined;
  const domain = typeof options?.domain === "string" ? options.domain : undefined;
  try {
    const result = await verify({
      presentation: verifiablePresentation,
      suite: verificationSuites(),
      documentLoader,
      challenge,
      domain,
      purpose: new AssertionProofPurpose(),
    });
    if (!result.verified) failure(result.error ?? new Error("presentation verification failed"));
    for (const item of [result.presentationResult, ...(result.credentialResults ?? [])]) {
      if (item) assertEveryProof(item);
    }
  } catch (error) {
    failure(error);
  }
}

export async function issueWithSuite(cryptosuite: IssuerProfile["cryptosuite"], credential: unknown): Promise<Record<string, unknown>> {
  const issuers = await loadIssuers();
  const profile = cryptosuite === "ecdsa-rdfc-2019" ? issuers.ecdsa : issuers.eddsa;
  return issueCredential(profile, credential);
}
