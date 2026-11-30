#!/usr/bin/env bash
# Off-server SQLite backup: runs deploy/backup-db.sh, then uploads the new .gz to a
# PRIVATE R2 bucket and deletes remote copies older than the retention window.
# Uses the rclone Docker image, so nothing else is installed on the host.
#
# Credentials live in .env.backup (gitignored, chmod 600), never in .env.prod, so
# the bot process never sees them:
#   BACKUP_R2_ACCOUNT_ID=...
#   BACKUP_R2_ACCESS_KEY_ID=...
#   BACKUP_R2_SECRET_ACCESS_KEY=...
#   BACKUP_R2_BUCKET=andean-bot-backups
#   BACKUP_R2_RETENTION_DAYS=30        (optional)
#
# Usage:
#   bash deploy/backup-to-r2.sh                 # backup + upload now
#   bash deploy/backup-to-r2.sh --install-cron  # daily at 08:00 UTC (03:00 Bogota)
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

BACKUP_DIR="${BACKUP_DIR:-/var/backups/andean-whatsapp-bot}"
CREDS_FILE="$ROOT_DIR/.env.backup"
RCLONE_IMAGE=rclone/rclone:1.75
LOG_FILE="$BACKUP_DIR/backup-to-r2.log"

if [ "${1:-}" = "--install-cron" ]; then
  line="0 8 * * * bash $ROOT_DIR/deploy/backup-to-r2.sh >> $LOG_FILE 2>&1"
  ( crontab -l 2>/dev/null | grep -v 'deploy/backup-to-r2.sh' ; echo "$line" ) | crontab -
  echo "Cron installed: $line"
  exit 0
fi

if [ ! -f "$CREDS_FILE" ]; then
  echo "Missing $CREDS_FILE (see header of this script)"
  exit 1
fi
# shellcheck disable=SC1090
set -a; . "$CREDS_FILE"; set +a
: "${BACKUP_R2_ACCOUNT_ID:?missing}" "${BACKUP_R2_ACCESS_KEY_ID:?missing}" "${BACKUP_R2_SECRET_ACCESS_KEY:?missing}" "${BACKUP_R2_BUCKET:?missing}"
RETENTION_DAYS="${BACKUP_R2_RETENTION_DAYS:-30}"

echo "=== $(date -u +%FT%TZ) local backup ==="
BACKUP_DIR="$BACKUP_DIR" bash "$SCRIPT_DIR/backup-db.sh"

LATEST="$(ls -1t "$BACKUP_DIR"/bot-*.sqlite.gz 2>/dev/null | head -1 || true)"
if [ -z "$LATEST" ]; then
  echo "No local backup found in $BACKUP_DIR"
  exit 1
fi

# Secrets go to rclone through a private env file, never through argv (visible in ps).
RCLONE_ENV="$(mktemp)"
trap 'rm -f "$RCLONE_ENV"' EXIT
cat > "$RCLONE_ENV" <<EOF
RCLONE_CONFIG_R2_TYPE=s3
RCLONE_CONFIG_R2_PROVIDER=Cloudflare
RCLONE_CONFIG_R2_ACCESS_KEY_ID=$BACKUP_R2_ACCESS_KEY_ID
RCLONE_CONFIG_R2_SECRET_ACCESS_KEY=$BACKUP_R2_SECRET_ACCESS_KEY
RCLONE_CONFIG_R2_ENDPOINT=https://$BACKUP_R2_ACCOUNT_ID.r2.cloudflarestorage.com
RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true
EOF

rclone() {
  docker run --rm --env-file "$RCLONE_ENV" -v "$BACKUP_DIR:/backups:ro" "$RCLONE_IMAGE" "$@"
}

echo "=== Upload $(basename "$LATEST") to r2:$BACKUP_R2_BUCKET ==="
rclone copyto "/backups/$(basename "$LATEST")" "r2:$BACKUP_R2_BUCKET/db/$(basename "$LATEST")"
rclone lsf "r2:$BACKUP_R2_BUCKET/db/" --include "$(basename "$LATEST")" | grep -q . \
  || { echo "Upload not visible in R2"; exit 1; }

echo "=== Prune remote backups older than ${RETENTION_DAYS}d ==="
rclone delete "r2:$BACKUP_R2_BUCKET/db/" --min-age "${RETENTION_DAYS}d" --include 'bot-*.sqlite.gz'

echo "=== Done: r2:$BACKUP_R2_BUCKET/db/$(basename "$LATEST") ==="
