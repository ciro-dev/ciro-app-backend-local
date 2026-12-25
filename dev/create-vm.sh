#!/usr/bin/env bash
# Creates the dev VM, once. Run it in Google Cloud Shell:
#   PROJECT_ID=my-project ./create-vm.sh
# Safe to run again: it skips what already exists.
set -euo pipefail
cd "$(dirname "$0")"

: "${PROJECT_ID:?Run it like this: PROJECT_ID=my-project ./create-vm.sh}"
# One of the cheapest regions, and the closest of them to the Middle East.
ZONE="${ZONE:-europe-west1-b}"
MACHINE_TYPE="${MACHINE_TYPE:-e2-small}" # 2 shared vCPU, 4 GB
REGION="${ZONE%-*}"
NAME=ciro-dev
OUT="$HOME/ciro-dev-secrets"
ACCOUNT="$NAME@$PROJECT_ID.iam.gserviceaccount.com"
export CLOUDSDK_CORE_PROJECT="$PROJECT_ID" CLOUDSDK_CORE_DISABLE_PROMPTS=1

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
exists() { "$@" >/dev/null 2>&1; }

umask 077
mkdir -p "$OUT"
[ -f "$OUT/DEV_SSH_KEY" ] || ssh-keygen -q -t ed25519 -N '' -C deploy -f "$OUT/DEV_SSH_KEY"

say "Google services"
gcloud services enable compute.googleapis.com speech.googleapis.com \
  translate.googleapis.com texttospeech.googleapis.com aiplatform.googleapis.com

say "Account of the VM, for speech, translation and Gemini without a JSON key"
exists gcloud iam service-accounts describe "$ACCOUNT" ||
  gcloud iam service-accounts create "$NAME" --display-name "Ciro dev"
for role in speech.client cloudtranslate.user aiplatform.user serviceusage.serviceUsageConsumer; do
  for try in 1 2 3 4 5 6; do # a new account takes a few seconds to be visible
    gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:$ACCOUNT" \
      --role "roles/$role" --condition None --format none && break
    [ "$try" -lt 6 ] || exit 1
    sleep 5
  done
done

say "Address and firewall"
exists gcloud compute addresses describe "$NAME" --region "$REGION" ||
  gcloud compute addresses create "$NAME" --region "$REGION"
ip="$(gcloud compute addresses describe "$NAME" --region "$REGION" --format 'value(address)')"
# SSH accepts keys only, never passwords. MongoDB and Redis are not open.
exists gcloud compute firewall-rules describe "$NAME" ||
  gcloud compute firewall-rules create "$NAME" --allow tcp:22,tcp:80,tcp:443 --target-tags "$NAME"

say "VM"
printf 'deploy:%s\n' "$(cat "$OUT/DEV_SSH_KEY.pub")" > "$OUT/ssh-keys.txt"
exists gcloud compute instances describe "$NAME" --zone "$ZONE" ||
  gcloud compute instances create "$NAME" --zone "$ZONE" --machine-type "$MACHINE_TYPE" \
    --image-family ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud \
    --boot-disk-size 30GB --boot-disk-type pd-balanced \
    --address "$ip" --tags "$NAME" --service-account "$ACCOUNT" --scopes cloud-platform \
    --metadata enable-oslogin=FALSE \
    --metadata-from-file "startup-script=startup.sh,ssh-keys=$OUT/ssh-keys.txt"
rm "$OUT/ssh-keys.txt"

say "Waiting for Docker on the VM, about 2 minutes"
for try in $(seq 1 40); do
  ssh -i "$OUT/DEV_SSH_KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -o BatchMode=yes \
    -o HashKnownHosts=no -o UserKnownHostsFile="$OUT/DEV_KNOWN_HOSTS" \
    "deploy@$ip" 'test -f /var/lib/ciro-ready' 2>/dev/null && break
  if [ "$try" = 40 ]; then
    echo "It is not ready. See: gcloud compute instances get-serial-port-output $NAME --zone $ZONE --project $PROJECT_ID"
    exit 1
  fi
  sleep 10
done

printf '%s\n' "$ip" > "$OUT/DEV_HOST"
[ -f "$OUT/DEV_ENV" ] || cat > "$OUT/DEV_ENV" <<ENV
# Address of the API. For your own: an A record to $ip, then its name here.
DOMAIN=${ip//./-}.sslip.io

# FILL THESE: a LiveKit project for dev only.
LIVEKIT_WS_URL=
LIVEKIT_API_KEY=
LIVEKIT_API_SECRET=

# none: the login code is 123456 for every number, and the admin routes are closed.
# taqnyat: real SMS, and it needs the two lines after it.
SMS_PROVIDER=none
SMS_API_KEY=
SMS_SENDER_ID=

# Optional. Push notifications: the Firebase JSON key on one line.
FIREBASE_SERVICE_ACCOUNT=
# Ready, nothing to change. Keep the MongoDB password after the first deploy.
NODE_ENV=staging
MONGO_ROOT_USERNAME=
MONGO_ROOT_PASSWORD=
MONGO_DB_NAME=
JWT_SECRET=$(openssl rand -hex 48)
JWT_ACCESS_EXPIRES_IN=15m
JWT_REFRESH_EXPIRES_IN=365d
ADMIN_API_KEY=$(openssl rand -hex 24)
GOOGLE_PROJECT_ID=$PROJECT_ID
PAYMENT_PROVIDER_WALLET_TOP_UP=mock
PAYMENT_PROVIDER_TRANSLATION_MINUTES=mock
ENV

say "The VM is ready: $ip"
echo "1. Fill the empty LiveKit lines:  nano $OUT/DEV_ENV"
echo "2. Add the 4 files in $OUT as GitHub secrets, each with its file name:"
echo "   DEV_HOST  DEV_SSH_KEY  DEV_KNOWN_HOSTS  DEV_ENV"
echo "3. Push to the dev branch."
