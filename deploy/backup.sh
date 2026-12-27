#!/usr/bin/env bash
# Snapshot the paper/test database. Does not back up a mainnet or a custody system.
set -euo pipefail
umask 077
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="${1:-$ROOT/data/backups}"
mkdir -p "$OUT"
TEMP="$(mktemp "$OUT/.rwaix-$STAMP.XXXXXXXX")"
trap 'rm -f "$TEMP"' EXIT
if [ -n "${DATABASE_URL:-}" ]; then
  FILE="$OUT/rwaix-$STAMP.sql"
  URL="$DATABASE_URL"
  # Other users can read a command line but not the environment, so pass the password as PGPASSWORD.
  if [[ "$URL" =~ ^([a-z]+://[^:/@]*):([^/@]*)@(.*)$ ]]; then
    URL="${BASH_REMATCH[1]}@${BASH_REMATCH[3]}"
    # Undo percent encoding: %40 becomes \x40, which printf %b turns into @.
    PGPASSWORD="$(printf '%b' "$(printf '%s' "${BASH_REMATCH[2]}" | sed 's/\\/\\\\/g; s/%/\\x/g')")"
    export PGPASSWORD
  fi
  pg_dump --dbname="$URL" --no-owner --file="$TEMP"
else
  DIR="${DATA_DIR:-$ROOT/data/pglite}"
  if [ ! -d "$DIR" ]; then
    echo "no DATA_DIR at $DIR and DATABASE_URL is unset" >&2
    exit 1
  fi
  FILE="$OUT/rwaix-pglite-$STAMP.tar"
  tar -C "$(dirname "$DIR")" -cf "$TEMP" -- "$(basename "$DIR")"
fi
mv "$TEMP" "$FILE"
echo "$FILE"
