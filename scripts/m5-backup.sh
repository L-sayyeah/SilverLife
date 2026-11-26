#!/usr/bin/env bash
set -euo pipefail
umask 077
# Required: PGHOST, PGUSER, PGDATABASE; PGPORT (optional); password via PGPASSWORD or .pgpass.
: "${PGHOST:?Set PGHOST}"
: "${PGUSER:?Set PGUSER}"
: "${PGDATABASE:?Set PGDATABASE}"
: "${BACKUP_DIR:?Set BACKUP_DIR}"
command -v pg_dump >/dev/null || { echo 'pg_dump is required' >&2; exit 1; }
command -v sha256sum >/dev/null || { echo 'sha256sum is required' >&2; exit 1; }
mkdir -p -- "$BACKUP_DIR"
BACKUP_DIR=$(cd -- "$BACKUP_DIR" && pwd)
stamp=$(date -u '+%Y%m%dT%H%M%SZ')
name="silverlife_${stamp}_$$.dump"
tmp=$(mktemp "$BACKUP_DIR/.silverlife-backup.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
# No DSN or password appears in the process command line.
pg_dump --format=custom --no-owner --no-privileges --file="$tmp" --dbname="$PGDATABASE"
# Archive format validity is checked before publication.
pg_restore --list "$tmp" >/dev/null
mv -- "$tmp" "$BACKUP_DIR/$name"
(cd -- "$BACKUP_DIR" && sha256sum "$name" > "$name.sha256")
trap - EXIT
printf 'Created %s and checksum manifest (secure permissions required).\n' "$BACKUP_DIR/$name"
