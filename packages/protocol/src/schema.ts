import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import { canonicalStringify } from "./canonical.js";
import { ProtocolError } from "./errors.js";
import { sha256Hex } from "./hash.js";

const schemaDir = join(dirname(fileURLToPath(import.meta.url)), "../../schemas/v1");

interface SchemaIndex {
  schemas: Record<string, string>;
}

const index = JSON.parse(readFileSync(join(schemaDir, "schema-index.json"), "utf8")) as SchemaIndex;
/** Stops at the first error. */
const first = new Ajv({ allErrors: false, strict: false });
/** Collects every error. The time for that grows with the square of their number, so it only sees small input. */
const every = new Ajv({ allErrors: true, strict: false });
const SMALL = 1_000;

for (const name of readdirSync(schemaDir)) {
  if (!name.endsWith(".schema.json")) continue;
  const schema = JSON.parse(readFileSync(join(schemaDir, name), "utf8")) as { $id?: string };
  first.addSchema(schema);
  every.addSchema(schema);
}

const ids = new Map<string, string>();
const digests = new Map<string, string>();

for (const [schemaId, file] of Object.entries(index.schemas)) {
  const raw = JSON.parse(readFileSync(join(schemaDir, file), "utf8")) as { $id: string };
  if (!first.getSchema(raw.$id)) throw new Error(`schema failed to compile: ${schemaId}`);
  ids.set(schemaId, raw.$id);
  digests.set(schemaId, `sha256:${sha256Hex(canonicalStringify(raw))}`);
}

/** Whether `data` consists of at most `limit` values. Does not look further than that. */
function hasAtMost(limit: number, data: unknown): boolean {
  const values = [data];
  for (const value of values) {
    if (typeof value !== "object" || value === null) continue;
    const members = Object.values(value);
    if (values.length + members.length > limit) return false;
    values.push(...members);
  }
  return true;
}

function fail(errors: ErrorObject[] | null | undefined): ProtocolError {
  const list = errors ?? [];
  const unknown = list.some((error) => error.keyword === "additionalProperties");
  const detail = list
    .map((error) => `${error.instancePath || "/"} ${error.message ?? error.keyword}`)
    .join("; ");
  return new ProtocolError(unknown ? "UNKNOWN_FIELD" : "SCHEMA_INVALID", detail || "schema validation failed");
}

/** Reports all errors of small input. For larger input, code and message describe the first error found. */
export function validateBySchemaId(schemaId: string, data: unknown): void {
  const id = ids.get(schemaId);
  const validate = id === undefined ? undefined : first.getSchema(id);
  if (id === undefined || !validate) throw new ProtocolError("SCHEMA_INVALID", `unknown schema ${schemaId}`);
  if (validate(data)) return;
  let errors = validate.errors;
  if (hasAtMost(SMALL, data)) {
    const all = every.getSchema(id) as ValidateFunction;
    all(data);
    errors = all.errors;
  }
  throw fail(errors);
}

export function schemaDigest(schemaId: string): string {
  const digest = digests.get(schemaId);
  if (!digest) throw new ProtocolError("SCHEMA_INVALID", `unknown schema ${schemaId}`);
  return digest;
}

export function listSchemaIds(): string[] {
  return Object.keys(index.schemas);
}
