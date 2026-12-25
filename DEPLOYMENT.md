# Production server

The backend runs on one Linux server (a Hostinger VPS):

```
phones, browsers ──https──> Nginx ──127.0.0.1:3008──> app ──> MongoDB
                         (on the server)            (Docker)──> Redis
```

`docker-compose.yml` starts everything that is in Docker. The project folder must be `/var/www/html/ciro-chat-backend`, because `docker-compose.yml` names the uploads folder with its full path.

> **The project folder holds `.env`, with every secret.** Nginx must never serve this folder. `deploy/nginx.conf.example` does not. Check it after each change of Nginx: see [Check from outside](#check-from-outside).

## Settings

All settings are in `.env` in the project folder. `.env.example` lists and explains them. Only the owner may read the file: `chmod 600 .env`.

The server does not start when a required setting is missing. The log names it:

```
docker compose logs app --tail 20
```

| Setting | In production |
|---|---|
| `NODE_ENV` | `production`. `docker-compose.yml` sets it when `.env` does not. |
| `MONGO_ROOT_USERNAME`, `MONGO_ROOT_PASSWORD`, `MONGO_DB_NAME` | Required. Only letters and digits in the password, because it becomes part of an address. |
| `JWT_SECRET` | Required, at least 32 characters. Changing it logs everybody out. |
| `ADMIN_API_KEY` | At least 32 characters. Empty closes the admin routes. |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_WS_URL` | Required. |
| `SMS_PROVIDER`, `SMS_API_KEY`, `SMS_SENDER_ID` | Required, with `SMS_PROVIDER=taqnyat`. Without a real provider every login code would be `123456`. |
| `REVIEW_PHONE_NUMBER`, `REVIEW_LOGIN_CODE` | Only while Apple or Google reviews the app: see [Store review](#store-review). |
| `FIREBASE_SERVICE_ACCOUNT` | Required. The JSON key, on one line. |
| `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_PRIVATE_KEY`, `APNS_ENV`, `APPLE_BUNDLE_ID` | Not required, but without them an iPhone does not ring while the app is closed: see [Calls on iPhones](#calls-on-iphones). |
| `SIGHTENGINE_API_USER`, `SIGHTENGINE_API_SECRET` | Required. Without them every new reel waits forever for its check. Five models look at one picture for every two seconds of video, so choose a plan with enough operations. Descriptions are checked in English only: Sightengine offers Arabic on request (`checkText` in `sightengine.provider.ts`). |
| `FRONTEND_URL` | Required. The address of the dashboard, without a slash at the end. |
| `MIN_APP_BUILD_IOS`, `MIN_APP_BUILD_ANDROID` | Not required. They make people update the app: see [Forced update](#forced-update). |
| `OPS_ALERT_WEBHOOK_URL` | Not required, but without it nobody hears about a report from a user, a failed backup, a wrong ledger or the daily limit of SMS. Reports need an answer within 24 hours: see [docs/moderation.md](docs/moderation.md). |

Make each secret with `openssl rand -hex 32`. Never use the same secret on two servers.

With `NODE_ENV=production`, Ciro Fuel, the wallet and the kids allowance answer 404: version 1 does not show them (`src/hidden-features.ts`). Use `NODE_ENV=staging` on a server where you want to test them.

After a change in `.env`, run `docker compose up -d`. `docker compose restart` keeps the old settings.

## First installation

1. Install Docker with the Compose plugin, Nginx, Certbot and rclone.
2. Clone the repository to `/var/www/html/ciro-chat-backend` and write `.env`.
3. Start it. The last command must answer with `"status":"ok"`.

   ```
   docker compose up -d --build
   docker compose ps
   curl http://127.0.0.1:3008/health
   ```
4. Copy the content of `store/web` of the app project to `/var/www/ciro-site`: the website with the privacy policy.
5. Get the certificates of `api.ciro.app` and `ciro.app` with Certbot, then install `deploy/nginx.conf.example` as its first lines say.
6. Install the [backup](#backups) and restore it once.
7. Run the checks in [Check from outside](#check-from-outside).

## Update

1. Make a backup: `sudo deploy/backup.sh ciro-backup:`
2. Write down the version that runs now: `git rev-parse --short HEAD`
3. Run:

   ```
   git pull
   docker compose up -d --build
   curl http://127.0.0.1:3008/health
   ```

   The app is away for a few seconds, and calls that are open at that moment end.

To go back: `git checkout <the version from step 2>`, then `docker compose up -d --build`.

### Only once: the first update from an older version

- Add the required settings from the table above to `.env` first. Older versions started without them.
- Older versions had a route that made an account for any phone number without an SMS code. If you keep the database, count the accounts that were made with it, then close them for whoever made them. The real owner logs in again with an SMS code.

  ```
  docker compose exec app node dist/scripts/remove-passwords.js
  docker compose exec app node dist/scripts/remove-passwords.js --apply
  ```
- Older versions wrote private messages to the log. The update deletes the old container together with its log. If you copied logs to another place, delete them there.
- Photos and videos of statuses from the 24 hours before the update do not open any more, because their folder moved.

## Calls on iPhones

Calls go to iPhones straight through Apple, not through Firebase.

1. In the Apple Developer account, open Certificates, Identifiers & Profiles > Keys and make a key with Apple Push Notifications service (APNs). Apple gives the file `AuthKey_<key id>.p8` only once, so keep it in a safe place.
2. Upload the same file in the Firebase console (Project settings > Cloud Messaging). Messages to iPhones need it there.
3. Set `APNS_KEY_ID` and `APNS_TEAM_ID`, and `APNS_PRIVATE_KEY` to the content of the file on one line: `awk 'NF {printf "%s\\n", $0}' AuthKey_<key id>.p8`
4. Set `APNS_ENV=production` and `APPLE_BUNDLE_ID` to the bundle id of the app. Then run `docker compose up -d`.
5. Install the app from TestFlight on an iPhone, close it and call it. The log must not say `APNs answered`.

How calls work: [docs/calls.md](docs/calls.md).

## Store review

The people who review the app for Apple and Google cannot receive our SMS. One phone number can log in with a fixed code instead.

1. Choose a phone number that the company owns and that nobody uses in the app. Anybody who knows the code can open its account, so never use a private number.
2. Make a code: `docker compose exec app node -p "crypto.randomInt(1e5, 1e6)"`
3. Set `REVIEW_PHONE_NUMBER` and `REVIEW_LOGIN_CODE` in `.env`, then run `docker compose up -d`.
4. Log in once with them on a phone, and fill in the profile. Do not delete this account or change its number.
5. Write the number and the code in App Store Connect (App Review Information) and in the Play Console (App access). Write them nowhere else.
6. After the review, empty both settings and run `docker compose up -d` again. The log says at every start while this login is open. Do the same steps with a new code for the next review.

This account is a normal one: the limit of 5 tries in 15 minutes applies, and it cannot be a super admin. On iPhone it may buy minutes with Apple's test money, because App Review pays with it.

## Forced update

When old versions of the app must stop, for example because of a security problem:

1. Publish the new version in both stores. Wait until everybody can download it: with a phased release (Apple) or a staged rollout (Google), people outside it would see the page and find no update.
2. Set `MIN_APP_BUILD_IOS` and `MIN_APP_BUILD_ANDROID` in `.env` to the first build number that may still be used. It is the number after `+` in `version:` in the app's `pubspec.yaml`. Set `REELS_IOS_STORE_URL` and `REELS_ANDROID_STORE_URL` to the pages of the app in the stores: the server does not start with a minimum and no link.
3. Run `docker compose up -d`, then check: `curl 'https://api.ciro.app/app/version?platform=ios'`

Older apps show only a page with a button to the store, at the next start or when they are opened again after an hour. To undo it, empty the settings and run `docker compose up -d`.

Versions of the app from before this check never show the page.

## Check from outside

Run these on your own computer, not on the server, and replace the domain and `<server ip>`.

| Command | Expected |
|---|---|
| `curl -i https://api.ciro.app/health` | 200 |
| `curl -m 5 http://<server ip>:3008/health` | No connection |
| `nc -vz -w 5 <server ip> 27018` | No connection |
| `curl -I http://<server ip>/ciro-chat-backend/.env` | 403 or 404. If it is 200, everybody can read your secrets: close it and change all of them. |
| `curl -I https://api.ciro.app/.env` | 404 |
| `curl -i https://ciro.app/privacy.html` | 200 |
| `curl -i https://ciro.app/.well-known/assetlinks.json` | 200, and the text names the Android app |
| `curl -i -X POST https://api.ciro.app/auth/register` | 404 |
| `curl -i -H 'x-admin-key: x' https://api.ciro.app/api/reels/moderation/hidden`, from an address that is not yours | 404 |

## Database

MongoDB is closed to the internet. To use Compass, open a tunnel on your own computer and keep it open:

```
ssh -N -L 27018:127.0.0.1:27018 <user>@<server ip>
```

Then connect to `mongodb://127.0.0.1:27018/?directConnection=true` with the user and password from `.env`.

## Backups

`deploy/backup.sh` copies the database and the uploaded files to another place every day. It keeps each day for 30 days. The copy holds private messages, so it is encrypted before it leaves the server.

### Install

1. Choose a place that is not this server, for example an S3 bucket, Google Drive or another server.
2. As root, run `rclone config` two times:
   - Make a remote for that place, for example with the name `storage`.
   - Make a remote of the type `crypt` with the name `ciro-backup`, on top of `storage:ciro`. rclone asks for a password. **Keep this password outside the server, for example in a password manager. Without it nobody can read the backup.**
3. Keep a copy of `.env` in the password manager too. It is not in the backup.
4. Run it once: `sudo deploy/backup.sh ciro-backup:`
5. Run it every night. `sudo crontab -e`, then add:

   ```
   15 2 * * * /var/www/html/ciro-chat-backend/deploy/backup.sh ciro-backup: >> /var/log/ciro-backup.log 2>&1
   ```

When a backup fails, the script tells `OPS_ALERT_WEBHOOK_URL`.

### Test a restore

Do this once now, and again every few months. It uses a separate container and does not touch the running server.

```
rclone lsf ciro-backup:days
rclone copy ciro-backup:days/<date>/database.archive.gz /root/restore
docker run -d --name restore-test mongo:8
sleep 10
docker exec -i restore-test mongorestore --archive --gzip --oplogReplay < /root/restore/database.archive.gz
docker exec restore-test mongosh --quiet chatapp --eval 'db.users.countDocuments()'
docker rm -f -v restore-test
rm -r /root/restore
```

Replace `chatapp` with your `MONGO_DB_NAME`. The last number must be about the number of your users.

### Restore after a loss

This replaces the database of the running server with the one from the backup.

```
docker compose stop app
rclone copy ciro-backup:days/<date>/database.archive.gz /root/restore
docker exec -i chat-mongo bash -c 'mongorestore --drop --archive --gzip --oplogReplay \
  --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" \
  --authenticationDatabase admin' < /root/restore/database.archive.gz
rclone copy ciro-backup:files/uploads uploads
rclone copy ciro-backup:files/private-uploads "$(docker volume inspect -f '{{.Mountpoint}}' ciro-chat-backend_ciro_private_uploads)"
docker compose up -d
```

The backup also holds the database users, so on a new server use the `MONGO_ROOT_USERNAME` and `MONGO_ROOT_PASSWORD` of the old one.

## Scripts

Run these in the project folder on the server.

| Command | What it does |
|---|---|
| `docker compose exec app node dist/scripts/user-role.js grant +9665XXXXXXXX` | Makes a user super admin, who can change the AI services. `remove` takes it back. |
| `docker compose exec app node dist/scripts/remove-passwords.js` | See [the first update](#only-once-the-first-update-from-an-older-version). |
