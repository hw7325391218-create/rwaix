import { ProtocolError, assertIso, signJws, verifyJws, type P256Key } from "@rwaix/protocol";
import { didDocument, publicKeyFromDidKey, type DidDocument } from "./did.js";

export interface CredentialStatus {
  type: "BitstringStatusListEntry";
  statusPurpose: "revocation" | "suspension";
  statusListIndex: string;
  statusListCredential: string;
}

export interface VerifiableCredential {
  schemaId: "rwaix.vc.v1";
  "@context": string[];
  type: string[];
  issuer: string;
  validFrom: string;
  validUntil: string;
  credentialSubject: { id: string; claims: Record<string, string> };
  credentialStatus?: CredentialStatus;
}

export interface DidResolver {
  resolve(did: string): DidDocument | undefined;
}

export function localResolver(extra: Record<string, DidDocument> = {}): DidResolver {
  return {
    resolve(did: string) {
      if (Object.hasOwn(extra, did)) return extra[did];
      if (did.startsWith("did:key:")) return didDocument(did, publicKeyFromDidKey(did));
      return undefined;
    },
  };
}

/** The keys that may sign for a DID, as `p256:` signer references. */
export function issuerKeys(resolver: DidResolver, did: string): string[] {
  const document = resolver.resolve(did);
  if (!document) throw new ProtocolError("NOT_FOUND", "issuer did");
  const methods = document.verificationMethod.filter((method) => document.assertionMethod.includes(method.id));
  if (methods.length === 0) throw new ProtocolError("NOT_FOUND", "verification method");
  return methods.map((method) => `p256:${Buffer.from(publicKeyFromDidKey(`did:key:${method.publicKeyMultibase}`)).toString("hex")}`);
}

export function issueCredential(key: P256Key, issuerDid: string, credential: VerifiableCredential): string {
  if (credential.issuer !== issuerDid) throw new ProtocolError("SCHEMA_INVALID", "vc issuer");
  return signJws(key, credential);
}

/** Checks the signature and the issuer's key. Pass `atTime` to also require that the credential is valid at that time. */
export function verifyCredential(jws: string, resolver: DidResolver, atTime?: string): { signer: string; credential: VerifiableCredential } {
  const encoded = jws.split(".")[1];
  if (!encoded) throw new ProtocolError("SIGNATURE_INVALID", "vc payload");
  let credential: VerifiableCredential;
  try {
    credential = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as VerifiableCredential;
  } catch {
    throw new ProtocolError("SIGNATURE_INVALID", "vc payload");
  }
  if (credential?.schemaId !== "rwaix.vc.v1" || !Array.isArray(credential.type) || !credential.type.includes("VerifiableCredential")) {
    throw new ProtocolError("SCHEMA_INVALID", "vc type");
  }
  const signer = verifyJws(jws, credential);
  if (!issuerKeys(resolver, credential.issuer).includes(signer)) {
    throw new ProtocolError("SIGNATURE_INVALID", "vc signer does not match the DID document");
  }
  if (atTime !== undefined) {
    for (const time of [atTime, credential.validFrom, credential.validUntil]) assertIso(time);
    if (atTime < credential.validFrom || atTime > credential.validUntil) throw new ProtocolError("EXPIRED", "vc is outside its validity period");
  }
  return { signer, credential };
}
