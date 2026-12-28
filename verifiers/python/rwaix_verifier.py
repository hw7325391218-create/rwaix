"""Independent kernel verifier.

Recomputes canonical JSON, SHA-256 digests, SD-JWT disclosure digests,
bitstring status bits, and the closed policy predicates. It does not import
the TypeScript packages. Groth16 pairing is intentionally out of scope.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
from datetime import datetime
from typing import Any


MAX_SAFE_INTEGER = 2**53 - 1
MAX_DEPTH = 100
TIMESTAMP = re.compile("([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})Z")


def canonical(value: Any, depth: int = 1) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        if abs(value) > MAX_SAFE_INTEGER:
            raise ValueError("canonical integer")
        return str(value)
    if isinstance(value, str):
        value.encode("utf-8")  # raises for a lone surrogate, as RFC 8785 requires
        return json.dumps(value, ensure_ascii=False)
    if depth > MAX_DEPTH:
        raise ValueError("canonical JSON is nested too deeply")
    if isinstance(value, list):
        return "[" + ",".join(canonical(item, depth + 1) for item in value) + "]"
    if isinstance(value, dict):
        for key in value:
            canonical(key)
        keys = sorted(value, key=lambda key: key.encode("utf-16-be"))
        return "{" + ",".join(canonical(key) + ":" + canonical(value[key], depth + 1) for key in keys) + "}"
    raise ValueError(f"unsupported {type(value)}")


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def digest(value: Any) -> str:
    return "sha256:" + sha256_hex(canonical(value))


def b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def disclosure_digest(disclosure: str) -> str:
    return b64url(hashlib.sha256(disclosure.encode("ascii")).digest())


def bit_at(raw: bytes, index: int) -> int:
    if type(index) is not int or not 0 <= index < len(raw) * 8:
        raise ValueError("status index out of range")
    byte = raw[index // 8]
    mask = 1 << (7 - (index % 8))
    return 1 if byte & mask else 0


class PolicyError(ValueError):
    """An evaluation without a decision. `code` is the registered error code."""

    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code


PARAMS: dict[str, tuple[str, ...]] = {
    "issuerAllowlist": ("issuers",),
    "statusNotIn": ("forbidden",),
    "evidenceFresh": ("maxAgeSeconds",),
    "fieldEquals": ("field", "equals"),
    "graphAcyclic": (),
    "graphWithinBudget": (),
    "purposeEquals": ("purpose",),
    "audienceEquals": ("audience",),
    "actionAllowlist": ("actions",),
    "requiredPresent": ("fields",),
    "deadlineNotPassed": (),
    "domainScopeMatch": ("fields",),
}
OPTIONAL_PARAMS: dict[str, tuple[str, ...]] = {
    "evidenceFresh": ("everyNode",),
}


def _safe_integer(value: Any) -> bool:
    return type(value) is int and abs(value) <= MAX_SAFE_INTEGER


def _seconds(value: Any) -> int:
    """Position of a UTC timestamp in seconds. Only real dates written as YYYY-MM-DDTHH:MM:SSZ are accepted."""
    match = TIMESTAMP.fullmatch(value) if isinstance(value, str) else None
    try:
        if match is None:
            raise ValueError
        year, *rest = (int(part) for part in match.groups())
        # ISO 8601 has a year 0 and datetime does not. The calendar repeats after 400 years of 146,097 days.
        moment = datetime(year or 400, *rest)
    except ValueError:
        raise PolicyError("SCHEMA_INVALID", f"bad timestamp {value}") from None
    days = moment.toordinal() - (0 if year else 146_097)
    return days * 86_400 + moment.hour * 3_600 + moment.minute * 60 + moment.second


def _strings(params: dict[str, Any], field: str) -> list[str]:
    value = params[field]
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        raise PolicyError("SCHEMA_INVALID", f"{field} must be a string array")
    return value


def _check_params(rule: dict[str, Any]) -> None:
    predicate, params = rule["predicate"], rule["params"]
    if predicate not in PARAMS:
        raise PolicyError("UNKNOWN_PREDICATE", predicate)
    if any(key not in PARAMS[predicate] + OPTIONAL_PARAMS.get(predicate, ()) for key in params):
        raise PolicyError("UNKNOWN_FIELD", f"unknown param of {predicate}")
    if any(key not in params for key in PARAMS[predicate]):
        raise PolicyError("SCHEMA_INVALID", f"missing param of {predicate}")


def _analyze(graph: dict[str, Any], budget: dict[str, int]) -> tuple[bool, int]:
    """Returns whether the graph has a cycle, and its depth in nodes."""
    nodes, edges = graph["nodes"], graph["edges"]
    if len(nodes) > budget["maxNodes"] or len(edges) > budget["maxEdges"]:
        raise PolicyError("GRAPH_LIMIT_EXCEEDED")
    following: dict[str, list[str]] = {node["nodeId"]: [] for node in nodes}
    if len(following) != len(nodes):
        raise PolicyError("SCHEMA_INVALID", "duplicate node")
    for edge in edges:
        if edge["from"] not in following or edge["to"] not in following:
            raise PolicyError("SCHEMA_INVALID", "edge leaves the node set")
        following[edge["from"]].append(edge["to"])

    depths: dict[str, int] = {}
    active: set[str] = set()
    cyclic = False
    steps = len(nodes) + len(edges)

    def walk(node_id: str) -> int:
        nonlocal cyclic, steps
        steps += 1
        if steps > budget["maxSteps"]:
            raise PolicyError("TIMEOUT", "graph walk exceeded maxSteps")
        if node_id in active:
            cyclic = True
            return 1
        if node_id not in depths:
            active.add(node_id)
            depth = 1
            for target in following[node_id]:
                depth = max(depth, 1 + walk(target))
            active.remove(node_id)
            depths[node_id] = depth
        return depths[node_id]

    for node_id in following:
        if node_id not in depths:
            walk(node_id)
    depth = max(depths.values(), default=0)
    if not cyclic and depth > budget["maxDepth"]:
        raise PolicyError("DEPTH_EXCEEDED")
    return cyclic, depth


def _status_rule(case: dict[str, Any], forbidden: set[str]) -> tuple[str, str]:
    subject = case["context"].get("subjectRef")
    entries = [item for item in case["statusSnapshot"]["entries"] if item["subjectRef"] == subject]
    if not subject or not entries:
        return "indeterminate", "STATUS_UNAVAILABLE"
    # A subject listed twice must not pass on its better entry.
    for entry in entries:
        if entry["status"] in forbidden:
            known = entry["status"] in ("REVOKED", "SUSPENDED", "EXPIRED")
            return "deny", f"STATUS_{entry['status']}" if known else "POLICY_NOT_SATISFIED"
    for entry in entries:
        if "validUntil" in entry and _seconds(case["evaluationTime"]) > _seconds(entry["validUntil"]):
            return "indeterminate", "STATUS_UNAVAILABLE"
    return "pass", "OK"


def _fresh_rule(case: dict[str, Any], max_age: Any, every_node: Any) -> tuple[str, str]:
    if not _safe_integer(max_age) or max_age < 0:
        raise PolicyError("SCHEMA_INVALID", "maxAgeSeconds")
    if not isinstance(every_node, bool):
        raise PolicyError("SCHEMA_INVALID", "everyNode")
    nodes = case["graph"]["nodes"]
    stamped = [node["capturedAt"] for node in nodes if node.get("capturedAt")]
    if not stamped:
        return "indeterminate", "EVIDENCE_UNAVAILABLE"
    for captured_at in stamped:
        age = _seconds(case["evaluationTime"]) - _seconds(captured_at)
        if age < 0 or age > max_age:
            return "deny", "EVIDENCE_STALE"
    if every_node and len(stamped) < len(nodes):
        return "indeterminate", "EVIDENCE_UNAVAILABLE"
    return "pass", "OK"


def _scope_rule(case: dict[str, Any], fields: list[str]) -> tuple[str, str]:
    terms = case["terms"]
    for field in fields:
        if field not in terms:
            return "indeterminate", "MISSING_REQUIRED_FIELD"
        payloads = [node.get("payload") or {} for node in case["graph"]["nodes"]]
        seen = {payload[field] for payload in payloads if isinstance(payload.get(field), str)}
        if not seen:
            return "indeterminate", "MISSING_REQUIRED_FIELD"
        if seen != {terms[field]}:
            return "deny", "DOMAIN_POLICY_SCOPE_MISMATCH"
    return "pass", "OK"


def _rule(rule: dict[str, Any], case: dict[str, Any], cyclic: bool, depth: int) -> tuple[str, str]:
    predicate, params = rule["predicate"], rule["params"]
    context, graph, terms = case["context"], case["graph"], case["terms"]
    ok = ("pass", "OK")
    if predicate == "issuerAllowlist":
        issuers = _strings(params, "issuers")
        credentials = [node for node in graph["nodes"] if node["nodeType"] == "CREDENTIAL"]
        if not credentials:
            return "indeterminate", "MISSING_AUTHORITY"
        allowed = all(node.get("issuer") and node["issuer"] in issuers for node in credentials)
        return ok if allowed else ("deny", "ISSUER_NOT_ALLOWED")
    if predicate == "statusNotIn":
        return _status_rule(case, set(_strings(params, "forbidden")))
    if predicate == "evidenceFresh":
        return _fresh_rule(case, params["maxAgeSeconds"], params.get("everyNode", False))
    if predicate == "fieldEquals":
        field, equals = params["field"], params["equals"]
        if not isinstance(field, str) or not isinstance(equals, str):
            raise PolicyError("SCHEMA_INVALID", "fieldEquals")
        if field not in terms:
            return "indeterminate", "MISSING_REQUIRED_FIELD"
        return ok if terms[field] == equals else ("deny", "POLICY_NOT_SATISFIED")
    if predicate == "graphAcyclic":
        return ("deny", "GRAPH_CYCLE") if cyclic else ok
    if predicate == "graphWithinBudget":
        # Node and edge counts were enforced before any rule ran.
        return ok if depth <= case["policy"]["budget"]["maxDepth"] else ("deny", "GRAPH_LIMIT_EXCEEDED")
    if predicate == "purposeEquals":
        return ok if context["purpose"] == params["purpose"] else ("deny", "PURPOSE_MISMATCH")
    if predicate == "audienceEquals":
        return ok if context["audience"] == params["audience"] else ("deny", "AUDIENCE_MISMATCH")
    if predicate == "actionAllowlist":
        return ok if context["requestedAction"] in _strings(params, "actions") else ("deny", "ACTION_NOT_ALLOWED")
    if predicate == "requiredPresent":
        present = all(terms.get(field) for field in _strings(params, "fields"))
        return ok if present else ("indeterminate", "MISSING_REQUIRED_FIELD")
    if predicate == "deadlineNotPassed":
        in_time = _seconds(case["evaluationTime"]) <= _seconds(context["deadline"])
        return ok if in_time else ("deny", "DEADLINE_PASSED")
    return _scope_rule(case, _strings(params, "fields"))


def evaluate(case: dict[str, Any]) -> dict[str, Any]:
    """Evaluates one schema-valid policy input. Raises PolicyError when there is no decision."""
    policy, graph = case["policy"], case["graph"]
    started, now = case["startedAtMs"], case["nowMs"]
    if not _safe_integer(started) or not _safe_integer(now) or now < started:
        raise PolicyError("SCHEMA_INVALID", "evaluation clock inputs are inconsistent")
    _seconds(case["evaluationTime"])
    _seconds(case["context"]["deadline"])
    if now - started > policy["budget"]["timeoutMs"]:
        raise PolicyError("TIMEOUT")
    if policy["version"] != case["context"]["policyVersion"]:
        raise PolicyError("POLICY_DIGEST_MISMATCH")
    for rule in policy["rules"]:
        _check_params(rule)
    cyclic, depth = _analyze(graph, policy["budget"])

    results = []
    fields = {key for node in graph["nodes"] for key in (node.get("payload") or {})}
    if policy["unknownField"] != "IGNORE_BEHAVIOR_KEEP_SIGNED" and not fields <= set(policy["allowedFields"]):
        results.append({"ruleId": "unknown-fields", "predicate": "unknownField", "outcome": "deny", "reasonCode": "UNKNOWN_FIELD"})
    for rule in policy["rules"]:
        outcome, reason = _rule(rule, case, cyclic, depth)
        results.append({"ruleId": rule["id"], "predicate": rule["predicate"], "outcome": outcome, "reasonCode": reason})

    # A decision commits to the digests of its inputs, so an input without a digest has no decision.
    try:
        for part in (policy, graph, {key: case[key] for key in ("context", "statusSnapshot", "terms")}):
            canonical(part)
    except ValueError as error:
        raise PolicyError("SCHEMA_INVALID", str(error)) from None

    for decision, outcome in (("DENY", "deny"), ("INDETERMINATE", "indeterminate")):
        reasons = [item["reasonCode"] for item in results if item["outcome"] == outcome]
        if reasons:
            return {"decision": decision, "reasonCodes": list(dict.fromkeys(reasons)), "predicateResults": results}
    return {"decision": "ALLOW", "reasonCodes": ["OK"], "predicateResults": results}


def _b64url_decode(text: str) -> bytes:
    """Unpadded base64url with exactly one accepted spelling per value."""
    try:
        raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except ValueError:
        raise ValueError("bad base64url") from None
    if b64url(raw) != text:
        raise ValueError("non-canonical base64url")
    return raw


def _parse(text: str) -> Any:
    try:
        return json.loads(text)
    except RecursionError:
        raise ValueError("JSON is nested too deeply") from None


def verify_jws_es256(jws: str, public_key: bytes) -> dict[str, Any]:
    """Verifies an RWAIX ES256 JWS and returns its payload.

    `public_key` is the compressed or uncompressed P-256 point the caller trusts. The header has to name
    the same key. Raises ValueError for a malformed token and InvalidSignature for a wrong signature.
    """
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec, utils

    parts = jws.split(".")
    if len(parts) != 3 or not all(parts):
        raise ValueError("malformed JWS")
    header = _parse(_b64url_decode(parts[0]).decode("utf-8"))
    key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), public_key)
    compressed = key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.CompressedPoint)
    if not isinstance(header, dict) or header.get("alg") != "ES256" or header.get("typ") != "JWS" or "crit" in header:
        raise ValueError("JWS header is not the RWAIX ES256 domain")
    if header.get("kid") != f"p256:{compressed.hex()}":
        raise ValueError("kid does not name the expected key")
    signature = _b64url_decode(parts[2])
    if len(signature) != 64:
        raise ValueError("bad ES256 signature length")
    der = utils.encode_dss_signature(int.from_bytes(signature[:32], "big"), int.from_bytes(signature[32:], "big"))
    key.verify(der, f"{parts[0]}.{parts[1]}".encode("ascii"), ec.ECDSA(hashes.SHA256()))
    text = _b64url_decode(parts[1]).decode("utf-8")
    payload = _parse(text)
    if canonical(payload) != text:
        raise ValueError("JWS payload is not canonical JSON")
    return payload
