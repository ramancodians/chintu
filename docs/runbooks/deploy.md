# Chintu VPS deployment

Chintu production targets the shared DentNode VPS at `82.112.238.26` with `chintu.co` and `*.chintu.co` behind Cloudflare. The release uses the `production` GitHub Environment and `APP_ENV=production`. The app runs as a singleton and listens on the shared `dentnode-edge` Docker network. Its PostgreSQL service has a dedicated private Docker network with no published port.

## Release

For a local release, build and test the release commit on a Linux AMD64 Docker engine. Tag the image with its Git revision and record its root filesystem layer list. Export it with `docker image save`, compress the archive and record its SHA-256. Transfer it to a private directory over operator SSH. On the VPS, verify the archive checksum, load the image, and compare its layer list and revision label with the local build. Use the full `sha256:` image ID reported by `docker image inspect` on the VPS because Docker storage backends can report different IDs for the same loaded content. Run `/opt/dentnode/apps/chintu.co/deploy.sh deploy-local <image-id>` through operator SSH. The controller checks PostgreSQL and app health and records both images for rollback. Keep both images on the VPS. The GitHub deploy user's dispatcher still accepts only immutable GHCR references.

For the public reception line, set `CHINTU_RECEPTION_NUMBER` in the root-owned `env/runtime.env`. Use the E.164 number assigned to the Plivo application with `POST https://chintu.co/api/calls/ivr/answer` as its answer URL. Generate the greeting once using Gemini's `Charon` voice with a natural Indian English accent. Save the WAV under the persistent `call-audio/chintu-reception/clips/` directory at the versioned filename referenced by the IVR router. Verify the public WAV before releasing the callback change. A signed callback for the configured number plays that clip when no business owns the number. Use a new filename for voice changes so Plivo can fetch the replacement immediately.

The reception webhook numbers calls per normalized caller ID from the first tracked call. It saves call IDs under the persistent `reception-history/` directory and reuses the same ordinal when Plivo retries a callback. The singleton app logs each new ordinal, the Plivo call ID, and the caller's last four digits. A call with withheld caller ID still receives the greeting. Use `docker logs --since 5m chintu-app` and filter for `[chintu:reception]` when testing.

Enable two-way conversation with `CHINTU_LIVE_ENABLED=true`, the existing `GEMINI_API_KEY` and Plivo account settings. `CHINTU_LIVE_MODEL` defaults to `gemini-3.8-live`. The phone bridge starts in Hindi or a saved preference and switches using what the caller says. Verify `hello-hi-v1.wav` at the public reception audio route before activation. After the deploy, verify the signed answer and a two-way bearer-authorized WebSocket call. The `[chintu:live]` events report the call ID, stream status, frame counts and latency to the first assistant audio. [Private recordings runbook](chintu-recordings.md)

### GitHub Actions releases

A successful `CI` push to `main` is required. The deployment workflow checks out that exact commit, publishes `ghcr.io/ramancodians/chintu@sha256:<digest>`, and calls the service-scoped VPS SSH dispatcher with the digest. For the first release, run the workflow with the successful commit SHA and `publish_only=true` to pull the private image onto the VPS for database preparation. The dispatcher uses the job's short-lived registry token and exits after the pull. After cutover, set the repository variable `CHINTU_VPS_DEPLOY_ENABLED=true` to deploy subsequent successful main pushes automatically.

Set `VPS_HOST`, `VPS_PORT`, `VPS_DEPLOY_USER` (`dentnode-chintu-deploy`), `VPS_KNOWN_HOSTS`, `VPS_SSH_PRIVATE_KEY`, and the browser Maps key `VITE_GOOGLE_MAPS_API_KEY` in the `production` environment. The deployer obtains a short-lived GHCR credential from Actions and transmits it on SSH standard input to the existing dispatcher. The server uses separate root-only runtime files for application credentials.

## Server setup

1. Install `deploy/vps/compose.yaml`, `deploy/vps/deploy.sh`, and `deploy/vps/init-db.sh` in `/opt/dentnode/apps/chintu.co`. Keep the scripts root-owned with mode `0755` and the Compose file root-owned. Create root-owned `state/` and `env/` directories at mode `0700`, and persistent `postgres/data/` and `data/` directories. Give the Compose containers access to their respective persistent directories.
2. Configure root-only `env/release.env`, `env/postgres.env`, `env/migration.env`, and `env/runtime.env` at mode `0600`. Use a verified digest for `docker.io/library/postgres:17-bookworm`. Create independent random passwords for the PostgreSQL admin, migrator, and runtime identities. Set the migrator connection string in `migration.env` and the runtime connection string in `runtime.env`. Use `db:5432/chintu` for both, with URL-encoded credentials and `?schema=public`. PostgreSQL initialization applies these passwords only to an empty data directory.
3. Preserve existing JWT and WhatsApp encryption secrets when transferring runtime settings directly between authenticated hosts. Replace the SQLite `DATABASE_URL` with the restricted PostgreSQL URL. Configure the `chintu.co` Google OAuth callback, embedded signup redirect, and provider webhooks at their providers. Compose sets `APP_URL`, `APP_DOMAIN`, `SITE_HOST`, and `D10_MCP_BASE_URL` from `SITE_HOST`. The old GCP app's Vertex ADC uses a VM identity. Remove `VERTEX_PROJECT` from the VPS runtime file to use the existing `GEMINI_API_KEY` unless a dedicated VPS Vertex credential has been provisioned.
4. Review and add `chintu.co` to the deployed shared SSH dispatcher allowlist and `/usr/local/sbin/dentnode-deploy`. Route it to `/opt/dentnode/apps/chintu.co/deploy.sh` and accept only `^ghcr\.io/ramancodians/chintu@sha256:[0-9a-f]{64}$` image references. Create `dentnode-chintu-deploy` with the exact service-scoped dispatcher sudo rule and the included SSH Match settings. Validate effective `sshd` configuration and keep the operator SSH session open while loading it.
5. Install the Caddy snippet as `/opt/dentnode/platform/caddy/sites/04-chintu.co.caddy`. Place a Cloudflare Origin CA certificate covering both `chintu.co` and `*.chintu.co` in the shared Caddy sites mount as `chintu.co-origin.crt` and its root-only private key as `chintu.co-origin.key`. Validate the complete shared Caddy configuration before reload. Confirm the app, AI, D10, and Calling Service ingress continues passing health checks. The Chintu snippet uses a fixed certificate so the shared D10 on-demand TLS guard stays in place.
6. Once the `chintu.co` zone is active in Cloudflare, use proxied A records for `@` and `*` pointing to `82.112.238.26` with Full (strict) origin TLS. Verify the edge certificate covers the apex and wildcard. Preserve existing domain records during the nameserver change. [Cloudflare DNS](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/) · [Origin CA certificates](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/)

## Data cutover

Source inventory was verified on November 27, 2026. GCE `d10-lite-vm` in project `d10-live-514321`, zone `asia-south1-a`, serves `https://34-47-254-169.sslip.io` from `/srv/d10-lite`. It had 4 users, 2 businesses, and approximately 12 MB of persistent data, including encrypted WhatsApp sessions and keys, MCP grants, calls, payments, sites, and AI credit records. Expect counts to change until the pause. The legacy URL contains its GCP IP and cannot become the new hostname through DNS.

1. Publish the tested image. Pull its digest on the VPS. From the root-owned service directory, set `APP_IMAGE` to that digest and use `docker compose --env-file env/release.env up -d db` to bootstrap PostgreSQL. Wait for database health. Run `docker compose --env-file env/release.env run --rm --no-deps migrate` with the candidate image to create the schema. Confirm applied history includes `20261127223000_postgresql_baseline`.
2. Rehearse with a consistent SQLite snapshot and the Chintu import procedure against a disposable empty target. Check all copied table counts and representative links, exact money amounts, timestamps, and encrypted state. Record fit and elapsed time. Keep the stage candidate isolated from live workers, provider webhooks, and WhatsApp sessions.
3. During the agreed pause, stop only the source app container so its jobs and SQLite writers quiesce. Take a final consistent SQLite backup, verify `PRAGMA integrity_check`, and transfer it and the persistent file tree directly over authenticated SSH. Exclude live database/WAL files when copying the persistent application directory to the VPS. The SQLite backup is an import and rollback artifact. Import once into an empty PostgreSQL target. Compare final source and destination counts and verify migration history, media and knowledge artifacts, and roles.
4. Deploy the candidate digest and verify public `/api/health`, `/api/health/ready`, OAuth, the Android App Links document if enabled, MCP discovery and reconnect, existing published tenant sites and their `/s/<slug>` fallback, and the configured provider callback endpoints. Treat WhatsApp, payment, and calling credentials as live while testing. Existing MCP clients may need to reconnect because the OAuth origin changed.
5. Keep the GCP VM, reserved IP, credentials, and final SQLite snapshot available for rollback. The old GCP hostname needs an explicit redirect or compatibility plan for its users and providers. Do not resume source workers while the new app is active.

With the candidate image in `APP_IMAGE` and the final snapshot in a root-only directory, import it from
the VPS application root:

```bash
docker compose --env-file env/release.env run --rm --no-deps \
  -v /absolute/path/to/final-snapshot.db:/migration/source.db:ro \
  --entrypoint bun migrate scripts/import-sqlite.ts /migration/source.db
```

The importer checks the baseline, destination emptiness, source integrity and table counts, then
commits the copy as one transaction. Save the count report with the cutover record.

## Operating the VPS service

`deploy.sh status` reports image references and container readiness. `deploy.sh rollback` starts the previously healthy app image on the current PostgreSQL database after schema compatibility is confirmed. For a cutover rollback, capture destination writes before switching back to the GCP source. Quiesce the destination workers before restarting the source to prevent duplicate messages, calls, and payment operations. Keep separate backups of PostgreSQL and the app's persistent file tree.

The previous calling Actions workflows used GCP IAP and the old VM's Docker stack. Their capabilities now run over operator SSH on the VPS. The GitHub deployment key can deploy and check status:

- Inspect the active provider with `docker exec chintu-app bun scripts/calling-diagnostics.ts --limit 5`. Handle output as account data.
- To assign an already rented number, run `docker exec chintu-app bun scripts/assign-number.ts <account-email> <number> --days 30 --dry-run`, verify the proposed change, and repeat without the dry-run flag when approved.
- To switch calling providers, edit `CALLING_PROVIDER` in root-only `env/runtime.env`. Redeploy the current digest through the root controller and verify provider readiness.
