#!/usr/bin/env bash
#
# Backup of the production server: the database and the uploaded files, copied
# to another place with rclone. Redis is not in it, because it holds only
# short-lived data. DEPLOYMENT.md says how to install this and how to restore.
#
#   deploy/backup.sh <rclone remote>        for example: deploy/backup.sh ciro-backup:
#
# What it leaves there:
#
#   files/uploads, files/private-uploads    the upload folders as they are now
#   days/<date>/database.archive.gz         the database of that day
#   days/<date>/removed-files/...           files that were deleted or replaced
#                                           on the server since the run before
#
# A day is deleted after 30 days, so what a user deletes does not stay in the
# backup for longer than that.
set -Eeuo pipefail

readonly KEEP_DAYS=30
readonly REMOTE=${1:?Usage: backup.sh <rclone remote>, for example: backup.sh ciro-backup:}
readonly TODAY=$(date -u +%F)

cd "$(dirname "$0")/.."
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# A backup that stopped working must not stay a secret until the day it is
# needed: tell the same webhook as the server's other alerts.
report_failure() {
  echo "Backup failed at line $1" >&2
  local url
  url=$(sed -n 's/^OPS_ALERT_WEBHOOK_URL=//p' .env | tail -n 1)
  [ -z "$url" ] || curl -fsS -m 10 -o /dev/null -H 'content-type: application/json' \
    -d "{\"code\":\"BACKUP_FAILED\",\"message\":\"The backup stopped at line $1 of backup.sh\",\"details\":null,\"at\":\"$(date -u +%FT%TZ)\"}" \
    "$url" || echo 'The alert could not be sent either' >&2
}
trap 'report_failure $LINENO' ERR

# `rclone` accepts both `remote:` and `remote:folder`.
place() {
  case $REMOTE in
    *:) echo "$REMOTE$1" ;;
    *) echo "$REMOTE/$1" ;;
  esac
}

# The folder on this server that the app sees as $1.
folder_of() {
  docker inspect chat-app-backend --format \
    "{{range .Mounts}}{{if eq .Destination \"$1\"}}{{.Source}}{{end}}{{end}}"
}

echo "$(date -u +%FT%TZ) Database"
# --oplog: the writes during the dump are in it too, so that all collections
# are from the same moment. The password goes through a pipe, because every
# user of the server can read the arguments of a command.
docker exec chat-mongo bash -c '
  mongodump --oplog --archive --gzip \
    --username "$MONGO_INITDB_ROOT_USERNAME" --authenticationDatabase admin \
    --config <(printf "password: \"%s\"\n" "$MONGO_INITDB_ROOT_PASSWORD")
' > "$work/database.archive.gz"
gzip -t "$work/database.archive.gz"
rclone copy "$work/database.archive.gz" "$(place "days/$TODAY")"

for name in uploads private-uploads; do
  echo "$(date -u +%FT%TZ) Files: $name"
  source=$(folder_of "/app/$name")
  [ -d "$source" ]
  rclone sync "$source" "$(place "files/$name")" \
    --backup-dir "$(place "days/$TODAY/removed-files/$name")"
done

echo "$(date -u +%FT%TZ) Old days"
oldest=$(date -u -d "-$KEEP_DAYS days" +%F)
days=$(rclone lsf --dirs-only "$(place days)")
for day in $days; do
  day=${day%/}
  if [[ $day =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ && $day < $oldest ]]; then
    rclone purge "$(place "days/$day")"
  fi
done

echo "$(date -u +%FT%TZ) Done"
