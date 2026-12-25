#!/usr/bin/env bash
# Runs on the dev server, called by .github/workflows/deploy-dev.yml:
#   update.sh IMAGE GITHUB_USER   (the registry token comes on stdin)
set -euo pipefail
cd /opt/ciro
umask 077
token="$(cat)"

# Pasted settings can carry Windows line ends, comments and empty lines.
tr -d '\r' < app.env | { grep -E '^[A-Z][A-Z0-9_]*=' || true; } > app.env.new
mv app.env.new app.env
value() { sed -n "s/^$1=//p" app.env | tail -1; }

missing=''
for name in DOMAIN MONGO_ROOT_USERNAME MONGO_ROOT_PASSWORD MONGO_DB_NAME JWT_SECRET \
  LIVEKIT_WS_URL LIVEKIT_API_KEY LIVEKIT_API_SECRET; do
  [ -n "$(value "$name")" ] || missing="$missing $name"
done
if [ -n "$missing" ]; then
  echo "Empty in the DEV_ENV secret:$missing" >&2
  exit 1
fi

user="$(value MONGO_ROOT_USERNAME)"
password="$(value MONGO_ROOT_PASSWORD)"
cat > .env <<ENV
IMAGE=$1
DOMAIN=$(value DOMAIN)
MONGO_ROOT_USERNAME=$user
MONGO_ROOT_PASSWORD=$password
MONGODB_URI=mongodb://$user:$password@mongo:27017/$(value MONGO_DB_NAME)?authSource=admin&replicaSet=rs0
ENV

trap 'docker logout ghcr.io >/dev/null' EXIT
printf '%s' "$token" | docker login ghcr.io -u "$2" --password-stdin >/dev/null
docker compose pull --quiet
if ! docker compose up -d --remove-orphans --wait --wait-timeout 240; then
  docker compose ps -a
  docker compose logs --tail 80 app
  exit 1
fi
docker image prune -af >/dev/null
docker compose ps
