#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${PGHOST:?Set PGHOST}"
: "${PGUSER:?Set PGUSER}"
: "${PGDATABASE:?Set PGDATABASE}"
: "${BACKUP_FILE:?Set BACKUP_FILE}"
if [[ ! "$PGDATABASE" =~ ^[A-Za-z0-9_]+_restore_test$ ]]; then
  echo 'Refusing restore: PGDATABASE must end in _restore_test' >&2
  exit 2
fi
if [[ "${M5_RESTORE_ACK:-}" != "I_UNDERSTAND_THIS_IS_A_DISPOSABLE_RESTORE_TEST_DB" ]]; then
  echo 'Refusing restore: explicit test-only acknowledgement required' >&2
  exit 2
fi
command -v pg_restore >/dev/null || { echo 'pg_restore is required' >&2; exit 1; }
command -v sha256sum >/dev/null || { echo 'sha256sum is required' >&2; exit 1; }
[[ -f "$BACKUP_FILE" && -f "$BACKUP_FILE.sha256" ]] || { echo 'Missing dump or SHA256 manifest' >&2; exit 2; }
base_dir=$(cd -- "$(dirname "$BACKUP_FILE")" && pwd)
base_name=$(basename "$BACKUP_FILE")
expected=$(cat -- "$BACKUP_FILE.sha256")
actual=$(cd -- "$base_dir" && sha256sum -- "$base_name")
if [[ "$expected" != "$actual" ]]; then
  echo 'Backup checksum mismatch' >&2
  exit 2
fi
pg_restore --list "$BACKUP_FILE" >/dev/null
# Require an empty target so an accidental restore cannot overwrite existing data.
occupied=$(psql -X --dbname="$PGDATABASE" --set=ON_ERROR_STOP=1 --tuples-only --no-align --command="SELECT
  EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema','public'))
  OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema')
  OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema')
  OR EXISTS(SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema')
  OR EXISTS(SELECT 1 FROM pg_extension WHERE extname<>'plpgsql')")
if [[ "$occupied" != "f" ]]; then
  echo 'Refusing restore: target database is not empty' >&2
  exit 2
fi
pg_restore --dbname="$PGDATABASE" --single-transaction --exit-on-error --no-owner --no-privileges "$BACKUP_FILE"
# Read-only smoke check: schema version + table availability.
psql -X --dbname="$PGDATABASE" --set=ON_ERROR_STOP=1 --command="SELECT MAX(version) AS schema_version FROM silverlife_schema_migrations"
psql -X --dbname="$PGDATABASE" --set=ON_ERROR_STOP=1 --command="SELECT COUNT(*) AS sessions FROM sessions"
echo 'Restore test completed. Separately verify representative profile and history data using the application API.'
