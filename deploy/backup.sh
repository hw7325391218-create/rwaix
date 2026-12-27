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
  pg_dump --dbname="$DATABASE_URL" --no-owner --file="$TEMP"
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
