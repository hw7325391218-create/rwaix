import assert from "node:assert/strict";
import { test } from "node:test";
import { keyFromSeed, signJws } from "@rwaix/protocol";
import { disclosureDigest, disclosureFor, issueSelectiveDisclosure, presentSelectiveDisclosure, verifySelectiveDisclosure } from "../src/index.js";

test("SD-JWT discloses only the presented claims", () => {
  const key = keyFromSeed("sd-issuer");
  const claims = { qualificationId: "qual-architect", recipientOrg: "org-design", birthYear: "1990" };
  const salts = { qualificationId: "salt-qualification-01", recipientOrg: "salt-recipient-org-01", birthYear: "salt-birth-year-0001" };
  const issued = issueSelectiveDisclosure(key, claims, salts);
  const presentation = presentSelectiveDisclosure(issued.issuerJws, [issued.disclosures.qualificationId, issued.disclosures.recipientOrg]);
  const verified = verifySelectiveDisclosure(presentation);
  assert.equal(verified.issuer, key.publicRef);
  assert.deepEqual(verified.claims, { qualificationId: "qual-architect", recipientOrg: "org-design" });
  assert.equal("birthYear" in verified.claims, false);
  assert.throws(() => verifySelectiveDisclosure(`${issued.issuerJws}~${issued.disclosures.birthYear}~not-a-disclosure~`));
});

test("SD-JWT can withhold every claim with a single trailing separator", () => {
  const key = keyFromSeed("sd-issuer");
  const { issuerJws } = issueSelectiveDisclosure(key, { birthYear: "1990" }, { birthYear: "salt-birth-year-0001" });
  const presentation = presentSelectiveDisclosure(issuerJws, []);
  assert.equal(presentation, `${issuerJws}~`);
  assert.deepEqual(verifySelectiveDisclosure(presentation), { issuer: key.publicRef, claims: {} });
  assert.throws(() => verifySelectiveDisclosure(`${issuerJws}~~`));
});

test("SD-JWT accepts any ordinary claim name and refuses reserved names, repeated digests and malformed payloads", () => {
  const key = keyFromSeed("sd-issuer");
  const present = (names: string[], extra: Record<string, unknown> = {}) => {
    const disclosures = names.map((name) => disclosureFor("salt-0000000000001", name, "value"));
    const payload = { schemaId: "rwaix.sd-jwt.v1", iss: key.publicRef, _sd_alg: "sha-256", _sd: disclosures.map(disclosureDigest), ...extra };
    return presentSelectiveDisclosure(signJws(key, payload), disclosures);
  };
  const names = ["constructor", "__proto__", "toString"];
  assert.deepEqual(Object.entries(verifySelectiveDisclosure(present(names)).claims), names.map((name) => [name, "value"]));
  const refused = { name: "ProtocolError", code: "SCHEMA_INVALID" };
  for (const name of ["_sd", "iss", "..."]) assert.throws(() => verifySelectiveDisclosure(present([name])), refused);
  const digest = disclosureDigest(disclosureFor("salt-0000000000001", "a", "value"));
  assert.throws(() => verifySelectiveDisclosure(present([], { _sd: [digest, digest] })), refused);
  assert.throws(() => verifySelectiveDisclosure(`e30.${Buffer.from("null").toString("base64url")}.x~`), refused);
});
