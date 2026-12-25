# Dev server

A push to `dev` builds the image, pushes it to GHCR, and runs it on one small
Google Cloud VM with MongoDB, Redis and https.

## Set up, once

1. Copy `.github/workflows/deploy-dev.yml` and `deploy/dev/` into the backend
   repo, and commit them on a new `dev` branch. Do not push yet.
2. Create a Google Cloud project with billing on. Upload `deploy/dev/` to Cloud
   Shell, and run there:

   ```
   PROJECT_ID=my-project bash create-vm.sh
   ```

   Another zone: `PROJECT_ID=my-project ZONE=europe-west1-b bash create-vm.sh`

3. Fill the LiveKit lines in `~/ciro-dev-secrets/DEV_ENV`.
4. In GitHub, open Settings > Secrets and variables > Actions, and add 4
   secrets. Each has the name and the content of a file in `~/ciro-dev-secrets`:
   `DEV_HOST`, `DEV_SSH_KEY`, `DEV_KNOWN_HOSTS`, `DEV_ENV`.
5. Push `dev`. Keep a copy of `DEV_ENV` in a password manager, then delete
   `~/ciro-dev-secrets`. GitHub never shows a secret again.

## Every day

- Deploy: push to `dev`.
- Go back: `git revert` the commit, and push.
- Change a setting: edit the `DEV_ENV` secret, then use "Re-run all jobs" on the
  last run. Keep `MONGO_ROOT_PASSWORD`: MongoDB keeps the first one.
- On the VM: `gcloud compute ssh ciro-dev --zone us-east1-b`, then
  - logs: `sudo docker logs -f --tail 200 ciro-dev-app-1`
  - super admin: `sudo docker exec ciro-dev-app-1 node dist/scripts/user-role.js grant +9665XXXXXXXX`
- Pay less: `gcloud compute instances stop ciro-dev --zone us-east1-b`, and `start`.

## Good to know

- With `SMS_PROVIDER=none` the login code is 123456 for every number. Use test
  data only.
- There are no backups. Dev data can be lost.
- SSH accepts only keys. MongoDB and Redis are not open to the internet.
