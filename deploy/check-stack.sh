#!/usr/bin/env bash
# Check a running compose stack: what the API process may do, its database, the deploy page, the VC-API and a clean stop.
# Start the stack first. The check adds one scenario run to the journal and restarts the API once.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BASE="http://127.0.0.1:8787"
ADMIN="0x1111111111111111111111111111111111111111"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

compose() { docker compose -f "$ROOT/deploy/docker-compose.yml" "$@"; }
in_api() { compose exec -T api "$@"; }
fail() { echo "check-stack: $*" >&2; exit 1; }
journal() { curl -fsS "$BASE/metrics" | awk '$1 == "rwaix_journal_entries" { print $2 }'; }

wait_for() {
  local what="$1" i
  shift
  for ((i = 0; i < 90; i++)); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  fail "$what"
}
healthy() { [[ "$(docker inspect --format '{{.State.Health.Status}}' "$API")" == healthy ]]; }
health_has() { curl -fsS "$BASE/health" > "$WORK/health" && grep -qE "$1" "$WORK/health"; }

API="$(compose ps -q api)"
[[ -n "$API" ]] || fail "the api service is not running"
wait_for "the api container did not become healthy" healthy
"$ROOT/deploy/healthcheck.sh" "$BASE"

# The process has no privileges and cannot change its own files.
in_api cat /proc/1/status > "$WORK/status"
grep -qE '^Uid:[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000$' "$WORK/status" || fail "the server does not run as uid 1000"
for set in CapPrm CapEff CapBnd; do
  grep -qE "^$set:[[:space:]]+0+\$" "$WORK/status" || fail "$set is not empty"
done
grep -qE '^NoNewPrivs:[[:space:]]+1$' "$WORK/status" || fail "the server could gain privileges"
in_api cat /proc/mounts > "$WORK/mounts"
grep -qE '^[^ ]+ / [^ ]+ ro(,| )' "$WORK/mounts" || fail "the root file system is writable"
in_api sh -c 'file="$(mktemp)" && rm "$file"' || fail "/tmp is not writable"
echo "the api runs as uid 1000 without capabilities, on a read-only file system"

# It reaches its database and the local chain.
health_has '"storage":"postgres"' || fail "the api does not use Postgres"
wait_for "the api does not follow anvil-a" health_has '"chainHead":"[0-9]+:0x'
echo "the api uses Postgres and follows anvil-a"

# The deploy page gets the same creation code as a full build of the contracts, which is in the image of `deploy`.
for name in RwaixToken RwaixDcnft; do
  curl -fsS "$BASE/api/deploy/initcode?contract=$name&admin=$ADMIN" > "$WORK/$name.served" || fail "no creation code for $name"
  compose run --rm --no-deps -T --entrypoint cat deploy "out/$name.sol/$name.json" > "$WORK/$name.built"
done
curl -fsS "$BASE/api/conformance" > "$WORK/conformance"

# A credential goes through the issuer and the verifier.
post() { curl -fsS -H 'content-type: application/json' --data-binary "@$2" "$BASE$1"; }
echo '{"credential":{"@context":["https://www.w3.org/ns/credentials/v2"],"type":["VerifiableCredential"],"credentialSubject":{"id":"urn:example:subject"}}}' > "$WORK/credential"
post /vc-api/credentials/issue "$WORK/credential" > "$WORK/issued" || fail "issuing failed"
post /vc-api/credentials/verify "$WORK/issued" > "$WORK/verified" || fail "verifying failed"

python3 - "$WORK" "$ADMIN" <<'PY'
import json
import sys

work, admin = sys.argv[1:]


def load(name):
    with open(f"{work}/{name}", encoding="utf-8") as file:
        return json.load(file)


for name in ("RwaixToken", "RwaixDcnft"):
    built = load(f"{name}.built")["bytecode"]["object"]
    if load(f"{name}.served")["initCode"] != built + admin[2:].rjust(64, "0"):
        sys.exit(f"check-stack: the creation code of {name} differs from the full build")
print("the deploy page offers the creation code of a full build")

failed = [module["moduleId"] for module in load("conformance")["modules"] if module["status"] == "fail"]
if failed:
    sys.exit(f"check-stack: conformance modules failed: {', '.join(failed)}")
if load("verified").get("verified") is not True:
    sys.exit("check-stack: an issued credential does not verify")
print("conformance modules pass, and an issued credential verifies")
PY

# SIGTERM reaches the server, which closes its database and exits with 0. The journal is still there after a restart.
curl -fsS -o /dev/null -X POST "$BASE/api/scenarios/cross/run"
before="$(journal)"
[[ "$before" -ge 1 ]] || fail "the journal is empty after a scenario"
docker stop -t 15 "$API" >/dev/null
code="$(docker inspect --format '{{.State.ExitCode}}' "$API")"
[[ "$code" == 0 ]] || fail "the server ended with exit code $code after SIGTERM"
docker start "$API" >/dev/null
wait_for "the api did not become healthy after a restart" healthy
after="$(journal)"
[[ "$after" == "$before" ]] || fail "the journal had $before entries before the restart and $after after it"
echo "the api stops cleanly and keeps its journal"
