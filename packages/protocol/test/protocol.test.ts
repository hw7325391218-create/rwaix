import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { p256 } from "@noble/curves/p256.js";
import { sha256 } from "@noble/hashes/sha256";
import { hexToBytes } from "@noble/hashes/utils";
import {
  assertIso,
  canonicalStringify,
  digestPrefixed,
  keyFromSeed,
  RWAIX_ACTION_TYPES,
  SCHEMA_RELEASE,
  schemaDigest,
  signJws,
  signRequest,
  signTypedData,
  typedDataDigest,
  validateBySchemaId,
  verifyJws,
  ProtocolError,
} from "@rwaix/protocol";

test("canonical JSON sorts keys and rejects unsafe numbers", () => {
  assert.equal(canonicalStringify({ b: 1, a: "x" }), '{"a":"x","b":1}');
  assert.equal(digestPrefixed({ b: 1, a: "x" }), digestPrefixed({ a: "x", b: 1 }));
  assert.throws(() => canonicalStringify({ n: 1.5 }), (error: unknown) => error instanceof ProtocolError && error.code === "SCHEMA_INVALID");
  assert.throws(() => canonicalStringify({ n: -0 }), (error: unknown) => error instanceof ProtocolError);
});

test("canonical JSON refuses values that other values could be confused with", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  let deep: unknown = "x";
  for (let level = 0; level < 100; level += 1) deep = [deep];
  assert.equal(canonicalStringify(deep).length, 203);
  for (const invalid of [
    "\ud800", "x\udfff", { "\udc00": 1 }, // lone surrogates all become U+FFFD in UTF-8
    [, 1], new Date(0), new Map([["a", 1]]), new Uint8Array(2),
    [deep], cyclic,
  ]) {
    assert.throws(() => canonicalStringify(invalid), { name: "ProtocolError", code: "SCHEMA_INVALID" });
  }
  assert.equal(canonicalStringify({ "\u{1f600}": "\u2028\u007f\u0001\n", a: Object.create(null) }), '{"a":{},"\u{1f600}":"\u2028\u007f\\u0001\\n"}');
});

test("EIP-712 matches the EIP-712 Mail signature vector", () => {
  const signature = signTypedData(
    hexToBytes("c85ef7d79691fe79573b1a7064c19c1a9819ebdbd1faaab1a8ec92344438aaf4"),
    {
      name: "Ether Mail",
      version: "1",
      chainId: 1,
      verifyingContract: "0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC",
    },
    "Mail",
    {
      Person: [
        { name: "name", type: "string" },
        { name: "wallet", type: "address" },
      ],
      Mail: [
        { name: "from", type: "Person" },
        { name: "to", type: "Person" },
        { name: "contents", type: "string" },
      ],
    },
    {
      from: { name: "Cow", wallet: "0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826" },
      to: { name: "Bob", wallet: "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB" },
      contents: "Hello, Bob!",
    },
  );
  assert.equal(
    signature,
    "0x4355c47d63924e8a72e509b65029052eb6c299d53a04e167c5775fd466751c9d07299936d304c153f6443dfa05f40ff007d72911b6f72307f996231605b915621c",
  );
});

test("RWAIX Action digest matches the chain 31337 vector in docs/signing-domain.md and Reference.t.sol", () => {
  const digest = typedDataDigest(
    { name: "RWAIX", version: "1", chainId: 31337, verifyingContract: "0x0000000000000000000000000000000000000001" },
    "Action",
    RWAIX_ACTION_TYPES,
    {
      protocolVersion: "rwaix-0.1.0",
      action: "executeIntent",
      chainId: 31337,
      audience: "rwaix:reference",
      nonce: "nonce-0001",
      deadline: 1791763200,
      payloadDigest: `0x${"ab".repeat(32)}`,
    },
  );
  assert.equal(Buffer.from(digest).toString("hex"), "4051484867bb06e748faac44ed73229ff2f6b1c6b736c21d619e0621ca2f8fe0");
});

test("UTC timestamps reject calendar rollovers and require whole seconds", () => {
  assertIso("2000-02-29T23:59:59Z");
  for (const invalid of [
    "1900-02-29T00:00:00Z",
    "2026-02-29T00:00:00Z",
    "2026-04-31T00:00:00Z",
    "2026-12-31T24:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-01-01T00:00:00.000Z",
  ]) {
    assert.throws(() => assertIso(invalid), { name: "ProtocolError", code: "SCHEMA_INVALID" });
  }
});

test("malformed JWS headers return protocol errors", () => {
  const payload = { n: "1" };
  const [, body, signature] = signJws(keyFromSeed("signer"), payload).split(".");
  for (const header of ["null", "[]", "false", "{"]) {
    const encoded = Buffer.from(header).toString("base64url");
    assert.throws(() => verifyJws(`${encoded}.${body}.${signature}`, payload), { name: "ProtocolError", code: "SIGNATURE_INVALID" });
  }
  const wrongDomain = Buffer.from("{}").toString("base64url");
  assert.throws(() => verifyJws(`${wrongDomain}.${body}.${signature}`, payload), { name: "ProtocolError", code: "SIGNING_DOMAIN_MISMATCH" });
});

test("JWS critical header extensions are refused", () => {
  const key = keyFromSeed("signer");
  const payload = { n: "1" };
  const header = Buffer.from(JSON.stringify({ alg: "ES256", typ: "JWS", kid: key.publicRef, crit: ["exp"], exp: 0 })).toString("base64url");
  const input = `${header}.${Buffer.from(canonicalStringify(payload)).toString("base64url")}`;
  const signature = p256.sign(sha256(input), key.privateKey).toCompactRawBytes();
  assert.throws(() => verifyJws(`${input}.${Buffer.from(signature).toString("base64url")}`, payload), { name: "ProtocolError", code: "SIGNING_DOMAIN_MISMATCH" });
});

test("JWS requires unpadded base64url and compact 64-byte ES256 signatures", () => {
  const payload = { n: "1" };
  const token = signJws(keyFromSeed("signer"), payload);
  const [header, body, signature] = token.split(".");
  const raw = Buffer.from(signature, "base64url");
  assert.equal(raw.length, 64);
  const der = p256.Signature.fromCompact(raw).toDERRawBytes();
  for (const invalid of [
    `${header}=.${body}.${signature}`,
    `${header}.${body}=.${signature}`,
    `${token}==`,
    `${token} `,
    `${header}.${body}.${Buffer.from(der).toString("base64url")}`,
  ]) {
    assert.throws(() => verifyJws(invalid, payload), { name: "ProtocolError", code: "SIGNATURE_INVALID" });
  }
});

test("JWS round-trip and schema unknown fields", () => {
  const key = keyFromSeed("signer");
  const payload = { schemaId: "rwaix.signing.v1", n: "1" };
  const jws = signJws(key, payload);
  assert.equal(verifyJws(jws, payload), key.publicRef);
  assert.throws(() => verifyJws(jws, { schemaId: "rwaix.signing.v1", n: "2" }), (error: unknown) => error instanceof ProtocolError && error.code === "SIGNATURE_INVALID");
  assert.throws(
    () =>
      validateBySchemaId("rwaix.request.registerObject.v1", {
        schemaId: "rwaix.request.registerObject.v1",
        protocolVersion: "rwaix-0.1.0",
        idempotencyKey: "idem-1",
        objectId: "obj-1",
        objectType: "SUBJECT",
        controller: key.publicRef,
        lifecyclePolicy: "NON_TRANSFERABLE",
        metadataDigest: digestPrefixed({}),
        unexpected: true,
      }),
    (error: unknown) => error instanceof ProtocolError && error.code === "UNKNOWN_FIELD",
  );
  assert.match(schemaDigest("rwaix.trade.envelope.v1"), /^sha256:[a-f0-9]{64}$/);
  const signed = signRequest(key, "resolveBinding", {
    schemaId: "rwaix.request.resolveBinding.v1",
    protocolVersion: "rwaix-0.1.0",
    idempotencyKey: "idem-r1",
    objectId: "obj-1",
  }, { nonce: "nonce-0001", deadline: "2026-10-12T00:00:00Z" });
  validateBySchemaId("rwaix.signed.v1", signed);
});

test("every place that names the schema release names the same one", () => {
  const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  for (const name of ["freeze.json", "schema-index.json"]) {
    assert.equal((JSON.parse(read(`packages/schemas/v1/${name}`)) as { schemaRelease: string }).schemaRelease, SCHEMA_RELEASE, name);
  }
  assert.match(read("VERSION"), new RegExp(`^schema release ${SCHEMA_RELEASE}$`, "m"));
});

test("small input reports every error, and large input stops at the first one", () => {
  const refusal = (nodes: unknown[], extra = {}) => {
    try {
      validateBySchemaId("rwaix.evidence.graph.v1", { schemaId: "rwaix.evidence.graph.v1", graphId: "g", nodes, edges: [], ...extra });
    } catch (error) {
      assert.ok(error instanceof ProtocolError);
      return error;
    }
    throw new Error("accepted");
  };
  // The unknown field decides the code, although it is not the only error.
  const small = refusal([{}], { surplus: 1 });
  assert.equal(small.code, "UNKNOWN_FIELD");
  assert.equal(small.message.split("; ").length, 6);

  const large = refusal(Array.from({ length: 20_000 }, () => ({})));
  assert.equal(large.code, "SCHEMA_INVALID");
  assert.ok(large.message.length < 200, `${large.message.length} characters`);
  const node = { nodeId: "n", nodeType: "OBSERVATION", sourceId: "s", controllerId: "c", contentDigest: digestPrefixed({}) };
  assert.equal(refusal([...Array.from({ length: 5_000 }, () => node), { ...node, surplus: 1 }]).code, "UNKNOWN_FIELD");
});
