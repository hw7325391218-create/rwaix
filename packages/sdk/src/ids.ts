import { ProtocolError } from "@rwaix/protocol";

/**
 * Other IDs go to whoever uses them first. An ID that starts with a signer reference, such as
 * `p256:02ab…:deliveries`, belongs to that signer.
 */
export function assertOwnId(id: string, signer: string): void {
  const owner = /^p256:[a-f0-9]{66}(?=:|$)/.exec(id)?.[0];
  if (owner !== undefined && owner !== signer) throw new ProtocolError("UNAUTHORIZED", "the ID belongs to another signer");
}
