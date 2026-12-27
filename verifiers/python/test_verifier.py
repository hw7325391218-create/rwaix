"""Run the shared kernel vectors. Exits non-zero when the Python verifier disagrees."""

import gzip
import json
import pathlib
import sys
from typing import Any, Callable

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from rwaix_verifier import (
    PolicyError,
    b64url,
    bit_at,
    canonical,
    digest,
    disclosure_digest,
    evaluate,
    verify_jws_es256,
)

VECTORS = pathlib.Path(__file__).resolve().parents[1] / "vectors"


def read(name: str) -> Any:
    return json.loads((VECTORS / name).read_text(encoding="utf-8"))


def refuse(what: str, function: Callable[..., Any], *args: Any, error: type = ValueError) -> None:
    try:
        function(*args)
    except error:
        return
    raise SystemExit(f"{what} was accepted")


def nested(levels: int) -> Any:
    value: Any = 0
    for _ in range(levels):
        value = [value]
    return value


def check_canonical(vectors: list) -> None:
    if canonical({"\ue000": 0, "\U00010000": 1}) != '{"\U00010000":1,"\ue000":0}':
        raise SystemExit("canonical keys are not in UTF-16 order")
    if canonical(-(2**53 - 1)) != "-9007199254740991":
        raise SystemExit("canonical negative safe integer")
    canonical(nested(100))
    refuse("nesting of 101 levels", canonical, nested(101))
    for value in (-(2**53), 2**53, 0.5, "\ud800", {"\udfff": 0}):
        refuse(f"canonical {value!r}", canonical, value)
    for item in vectors:
        got = canonical(item["value"])
        if got != item["canonical"]:
            raise SystemExit(f"canonical {item['canonical']!r} != {got!r}")
        if digest(item["value"]) != item["digest"]:
            raise SystemExit("digest mismatch")


def outcome(case: dict) -> dict:
    try:
        return evaluate(case)
    except PolicyError as error:
        return {"error": error.code}


def check_policies() -> int:
    rules = read("policy-rules.json")
    cases = [(item["id"], {**rules["base"], **item["input"]}, item["expect"]) for item in rules["cases"]]
    cases += [(item["id"], item["input"], item["expect"]) for item in read("kernel.json")["policies"]]
    for name, case, expected in cases:
        got = outcome(case)
        if got != expected:
            raise SystemExit(f"policy {name}: {got} != {expected}")
    return len(cases)


def check_signatures(disclosed: dict) -> None:
    if disclosure_digest(disclosed["disclosure"]) != disclosed["digest"]:
        raise SystemExit("sd-jwt digest")
    issuer = bytes.fromhex(disclosed["publicKeyHex"])
    token = disclosed["issuerJws"]
    if disclosed["digest"] not in verify_jws_es256(token, issuer)["_sd"]:
        raise SystemExit("sd-jwt commitment")

    key = ec.generate_private_key(ec.SECP256R1())
    public = key.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.CompressedPoint
    )
    header = {"alg": "ES256", "typ": "JWS", "kid": f"p256:{public.hex()}"}

    def signed(header_json: str, payload: str) -> str:
        signing_input = f"{b64url(header_json.encode())}.{b64url(payload.encode())}"
        r, s = utils.decode_dss_signature(key.sign(signing_input.encode(), ec.ECDSA(hashes.SHA256())))
        return f"{signing_input}.{b64url(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"

    good = signed(json.dumps(header), '{"a":1}')
    if verify_jws_es256(good, public) != {"a": 1}:
        raise SystemExit("signed payload")
    first, payload, signature = good.split(".")
    for what, changed in (
        ("another algorithm", {**header, "alg": "none"}),
        ("another type", {**header, "typ": "JWT"}),
        ("a critical extension", {**header, "crit": ["exp"]}),
        ("a missing kid", {"alg": "ES256", "typ": "JWS"}),
        ("a header that is not an object", [header]),
    ):
        refuse(what, verify_jws_es256, signed(json.dumps(changed), '{"a":1}'), public)
    refuse("a deeply nested header", verify_jws_es256, signed("[" * 100_000, "{}"), public)
    refuse("a payload that is not canonical", verify_jws_es256, signed(json.dumps(header), '{"b":1, "a":2}'), public)
    refuse("the key of another signer", verify_jws_es256, good, issuer)
    refuse("a padded signature", verify_jws_es256, good + "==", public)
    refuse("a short signature", verify_jws_es256, good[:-4], public)
    refuse("a fourth part", verify_jws_es256, good + ".x", public)
    refuse("an empty payload", verify_jws_es256, f"{first}..{signature}", public)
    swapped = f"{first}.{b64url(b'{}')}.{signature}"
    refuse("a replaced payload", verify_jws_es256, swapped, public, error=InvalidSignature)


def check_status(status: dict) -> None:
    raw = gzip.decompress(bytes.fromhex(status["gzipHex"]))
    if bit_at(raw, status["index"]) != status["bit"]:
        raise SystemExit("status bit")
    for index in (-1, 0.5, True, len(raw) * 8):
        refuse(f"status index {index}", bit_at, raw, index)


def main() -> None:
    kernel = read("kernel.json")
    check_canonical(kernel["canonical"])
    passed = check_policies()
    check_signatures(kernel["sdJwt"])
    check_status(kernel["status"])
    print(f"python verifier passed {passed} policy vectors")


if __name__ == "__main__":
    main()
