#!/bin/sh
# Periodic pg_dump of both databases into ./backups, with retention.
# Restore example:  pg_restore -h localhost -U postgres -d support --clean backups/support_<ts>.dump
set -eu

INTERVAL="${BACKUP_INTERVAL_SECONDS:-86400}"
RETENTION="${BACKUP_RETENTION_DAYS:-14}"

until pg_isready -q; do sleep 2; done
rm -f /backups/*.dump.tmp   # left over when the container was stopped in the middle of a dump

while true; do
  ts="$(date +%Y%m%d_%H%M%S)"
  failed=""
  for db in support n8n; do
    if pg_dump -Fc -d "$db" -f "/backups/${db}_${ts}.dump.tmp"; then
      mv "/backups/${db}_${ts}.dump.tmp" "/backups/${db}_${ts}.dump"
      echo "[backup] ok ${db}_${ts}.dump"
    else
      rm -f "/backups/${db}_${ts}.dump.tmp"
      echo "[backup] FAILED $db" >&2
      failed="$failed $db"
    fi
  done
  # movie-agent's monitor reads this and alerts the admin.
  if [ -z "$failed" ]; then echo "ok $ts"; else echo "FAILED:$failed ($ts)"; fi > /logs/backup.status || true
  find /backups -name '*.dump' -mtime +"$RETENTION" -delete
  sleep "$INTERVAL"
done
