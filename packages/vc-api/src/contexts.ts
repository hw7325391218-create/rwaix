import ContextResolver, { type ActiveContext, type ResolvedContext, type ResolveOptions } from "jsonld/lib/ContextResolver.js";
import { VcApiError } from "./error.js";

/** Characters in an IRI that a context defines. */
const MAX_IRI = 2_000;

/** A context can add to the IRIs of the one before, and nested values can apply it a hundred times over. */
function assertShort({ mappings, "@vocab": vocab, "@base": base }: ActiveContext): void {
  for (const iri of [vocab, base, ...Array.from(mappings.values(), (term) => term?.["@id"])]) {
    if (typeof iri === "string" && iri.length > MAX_IRI) throw new VcApiError(400, "a context defines an IRI that is too long");
  }
}

/**
 * Resolves the contexts of one document. By default jsonld keeps contexts for the whole process, also those that come
 * with a request. One request could then change what the same context means in later ones, or put an import in the
 * place of a published context.
 */
export class DocumentContexts extends ContextResolver {
  constructor() {
    super({ sharedCache: new Map() });
  }

  override async resolve(options: ResolveOptions): Promise<ResolvedContext[]> {
    const contexts = await super.resolve(options);
    return contexts.map((context) => ({
      document: context.document,
      getProcessed: (active) => context.getProcessed(active),
      setProcessed(active, processed) {
        // For an import, jsonld keeps the definitions here and processes them afterwards.
        if (processed.context?.mappings instanceof Map) assertShort(processed.context);
        context.setProcessed(active, processed);
      },
    }));
  }
}
