import type { EvaluationInput, EvidenceGraph } from "@rwaix/policy-engine";
import { ProtocolError, digestPrefixed, secondsBetween, verifyJws } from "@rwaix/protocol";

/** Returns the `p256:` keys that may sign for an issuer. Throws if the issuer cannot be resolved. */
export type IssuerKeys = (issuer: string) => readonly string[];

export interface CredentialEnvelope {
  issuer: string;
  subjectRef: string;
  claims?: Record<string, unknown>;
  validFrom: string;
  validUntil: string;
  proof?: string;
}

/** What is kept of a credential. Its claims stay out of the state of the service, except for their digests. */
interface CheckedCredential {
  /** Of the credential without its proof. */
  digest: string;
  issuer: string;
  /** The key that signed it. The issuer can withdraw this key later. */
  signer: string;
  subjectRef: string;
  validFrom: string;
  validUntil: string;
  claimDigests: Map<string, string>;
}

/** How far `evaluationTime` may be from the clock of the service. */
const MAX_SKEW_SECONDS = 300;

/**
 * Evidence that this service has checked itself.
 *
 * A graph counts once the controller of every node has submitted it. A credential node counts if its
 * `contentDigest` is the digest of a credential, without its proof, that the issuer has signed.
 */
export class EvidenceBook {
  /** Who submitted a graph, by its digest. */
  private readonly graphs = new Map<string, Set<string>>();
  private readonly credentials = new Map<string, CheckedCredential>();

  constructor(private readonly issuerKeys: IssuerKeys) {}

  /** Checks a credential. Nothing is stored before `add`. */
  check(credential: CredentialEnvelope): CheckedCredential {
    const { proof, ...body } = credential;
    if (!proof) throw new ProtocolError("SIGNATURE_INVALID", "the credential needs a proof of its issuer");
    const { issuer, subjectRef, validFrom, validUntil, claims = {} } = body;
    const signer = verifyJws(proof, body);
    if (!this.signsFor(issuer, signer)) throw new ProtocolError("SIGNATURE_INVALID", "the credential is not signed by its issuer");
    const claimDigests = new Map(Object.entries(claims).map(([name, value]) => [name, digestPrefixed(value)]));
    return { digest: digestPrefixed(body), issuer, signer, subjectRef, validFrom, validUntil, claimDigests };
  }

  add(graph: EvidenceGraph, submitter: string, credential?: CheckedCredential): void {
    const root = digestPrefixed(graph);
    this.graphs.set(root, (this.graphs.get(root) ?? new Set()).add(submitter));
    if (credential) this.credentials.set(credential.digest, credential);
  }

  /** Throws unless everything that the decision will rest on is known to this service. */
  assertKnown(input: EvaluationInput, now: string, statusOf: (subjectRef: string) => { status: string; updatedAt: string } | undefined): void {
    const { context, graph, policy, statusSnapshot, evaluationTime } = input;
    if (Math.abs(secondsBetween(evaluationTime, now)) > MAX_SKEW_SECONDS) {
      throw new ProtocolError("STATE_CONFLICT", "evaluationTime is not the current time");
    }
    const submitters = this.graphs.get(digestPrefixed(graph));
    const compared = new Set(policy.rules.flatMap(({ predicate, params }) => (predicate === "domainScopeMatch" ? [params.fields].flat() : [])));
    // Many nodes can name the same credential, so look at each one once.
    const usable = new Map<string, CheckedCredential & { comparedClaims: string[] }>();
    for (const node of graph.nodes) {
      const missing = (reason: string) => new ProtocolError("EVIDENCE_UNAVAILABLE", `node ${node.nodeId}: ${reason}`);
      if (node.nodeType !== "CREDENTIAL") {
        if (!submitters?.has(node.controllerId)) throw missing("its controller has not submitted this graph");
        continue;
      }
      let credential = usable.get(node.contentDigest);
      if (!credential) {
        const known = this.credentials.get(node.contentDigest);
        if (!known) throw missing("no credential with this digest has been submitted");
        if (!this.signsFor(known.issuer, known.signer)) throw missing("the key that signed the credential no longer belongs to its issuer");
        if (known.subjectRef !== context.subjectRef) throw missing("the credential is about another subject");
        if (evaluationTime < known.validFrom || evaluationTime > known.validUntil) throw missing("the credential is not valid at this time");
        credential = { ...known, comparedClaims: [...known.claimDigests.keys()].filter((name) => compared.has(name)) };
        usable.set(node.contentDigest, credential);
      }
      const { issuer, validFrom, claimDigests, comparedClaims } = credential;
      if (node.issuer !== issuer) throw missing("the credential has another issuer");
      // What the node says has to come from the issuer, because anyone can submit a credential. That includes its time:
      // the latest one that the issuer has signed is `validFrom`.
      if (node.capturedAt !== undefined && node.capturedAt > validFrom) throw missing("capturedAt is later than validFrom of the credential");
      const payload = node.payload ?? {};
      for (const [name, value] of Object.entries(payload)) {
        if (claimDigests.get(name) !== digestPrefixed(value)) throw missing(`payload.${name} is not a claim of the credential`);
      }
      // Otherwise the caller could leave out a claim that speaks against the terms, and state a better one in another node.
      // The policy skips values that are not text.
      const hidden = comparedClaims.find((name) => typeof payload[name] !== "string");
      if (hidden !== undefined) throw missing(`payload does not state the claim ${hidden} as text, but the policy compares it`);
    }
    for (const entry of statusSnapshot.entries) {
      const record = statusOf(entry.subjectRef);
      if (!record) throw new ProtocolError("STATUS_UNAVAILABLE", entry.subjectRef);
      if (record.status !== entry.status || statusSnapshot.asOf < record.updatedAt || statusSnapshot.asOf > now) {
        throw new ProtocolError("STATUS_STALE", `${entry.subjectRef} differs from the recorded status`);
      }
    }
  }

  toJSON() {
    return {
      graphs: [...this.graphs].map(([root, signers]): [string, string[]] => [root, [...signers]]),
      credentials: [...this.credentials.values()].map((credential) => ({ ...credential, claimDigests: [...credential.claimDigests] })),
    };
  }

  loadJSON(raw: Partial<ReturnType<EvidenceBook["toJSON"]>> | undefined): void {
    this.graphs.clear();
    this.credentials.clear();
    for (const [root, signers] of raw?.graphs ?? []) this.graphs.set(root, new Set(signers));
    for (const credential of raw?.credentials ?? []) this.credentials.set(credential.digest, { ...credential, claimDigests: new Map(credential.claimDigests) });
  }

  private signsFor(issuer: string, key: string): boolean {
    return (issuer.startsWith("p256:") ? [issuer] : this.issuerKeys(issuer)).includes(key);
  }
}
