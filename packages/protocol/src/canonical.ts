import { ProtocolError } from "./errors.js";

/** Nesting accepted in signed data. Protocol documents stay far below it. The limit also stops cyclic values. */
const MAX_DEPTH = 100;

function encodeString(value: string): string {
  // RFC 8785 §3.2.2.2 requires an error: UTF-8 cannot carry a lone surrogate, so different strings would share a digest.
  if (/\p{Surrogate}/u.test(value)) throw new ProtocolError("SCHEMA_INVALID", "a string contains a lone surrogate");
  return JSON.stringify(value);
}

function encode(value: unknown, depth: number): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0) || !Number.isSafeInteger(value)) {
      throw new ProtocolError("SCHEMA_INVALID", "canonicalization rejects non-safe integer numbers; amounts must be strings");
    }
    return String(value);
  }
  if (typeof value === "string") return encodeString(value);
  if (depth > MAX_DEPTH) throw new ProtocolError("SCHEMA_INVALID", "canonical JSON is nested too deeply");
  // Array.from visits holes, which map() skips.
  if (Array.isArray(value)) return `[${Array.from(value, (item) => encode(item, depth + 1)).join(",")}]`;
  if (typeof value === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) {
      throw new ProtocolError("SCHEMA_INVALID", "only plain objects are canonical JSON");
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const key of keys) {
      const child = record[key];
      if (child === undefined) {
        throw new ProtocolError("SCHEMA_INVALID", `undefined field ${key} is not canonical JSON`);
      }
      parts.push(`${encodeString(key)}:${encode(child, depth + 1)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new ProtocolError("SCHEMA_INVALID", `unsupported canonical type ${typeof value}`);
}

/** RFC 8785 subset: sorted object keys, no whitespace, safe integers only. */
export function canonicalStringify(value: unknown): string {
  return encode(value, 1);
}
