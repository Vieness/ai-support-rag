#!/bin/sh
# Periodic pg_dump of both databases into ./backups, with retention.
# With BACKUP_COPY_DIR set, every dump is also copied to /backups-copy, which should be another physical disk.
# Restore example:  pg_restore -h localhost -U postgres -d support --clean backups/support_<ts>.dump
set -eu

INTERVAL="${BACKUP_INTERVAL_SECONDS:-86400}"
RETENTION="${BACKUP_RETENTION_DAYS:-14}"

until pg_isready -q; do sleep 2; done
rm -f /backups/*.dump.tmp /backups-copy/*.dump.tmp   # left over when the container was stopped in the middle of a dump

# Copies the dumps that are missing there (also those made while the disk was away) and compares them byte by byte.
copy_dumps() {
  for f in /backups/*.dump; do
    [ -e "$f" ] || continue
    to="/backups-copy/$(basename "$f")"
    [ -e "$to" ] && continue
    cp "$f" "$to.tmp" && cmp -s "$f" "$to.tmp" && mv "$to.tmp" "$to" || { rm -f "$to.tmp"; return 1; }
    echo "[backup] copied $(basename "$f")"
  done
}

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
  find /backups -name '*.dump' -mtime +"$RETENTION" -delete
  if [ -n "${BACKUP_COPY_DIR:-}" ]; then
    if copy_dumps; then
      find /backups-copy -name '*.dump' -mtime +"$RETENTION" -delete || true
    else
      echo "[backup] FAILED copy to $BACKUP_COPY_DIR" >&2
      failed="$failed copy to $BACKUP_COPY_DIR"
    fi
  fi
  # movie-agent's monitor reads this and alerts the admin.
  if [ -z "$failed" ]; then echo "ok $ts"; else echo "FAILED:$failed ($ts)"; fi > /logs/backup.status || true
  sleep "$INTERVAL"
done
