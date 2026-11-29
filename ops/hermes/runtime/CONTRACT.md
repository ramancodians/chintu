# Isolated Hermes runtime

Build from the Chintu repository root. Supply a registry digest for the upstream Hermes v0.18 image. BuildKit preserves the seeded ownership of the inherited `/opt/data` volume. Resolve the built or released Chintu image to its immutable local ID or registry digest before passing it to the launcher. [Hermes Docker reference](https://hermes-agent.nousresearch.com/docs/user-guide/docker)

```sh
docker build -f ops/hermes/runtime/Dockerfile \
  --build-arg "HERMES_BASE_IMAGE=$HERMES_BASE_DIGEST" \
  -t chintu-hermes-runtime:local .
docker image inspect --format '{{.Id}}' chintu-hermes-runtime:local
```

The supervisor calls `python3 ops/hermes/runtime/launcher.py start --instance <uuid> --profile <name> --generation <integer> --image <digest> --ipc <directory> --model <model>`. It supplies distinct instance bearer keys in `CHINTU_HERMES_GATEWAY_KEY` and `CHINTU_HERMES_MODEL_KEY`. The launcher uses the configured local Linux Docker daemon and the image must already be present. Docker runs UID and GID 10000, including when the daemon uses rootless UID mapping. Configure cgroup v2 resource delegation when using a rootless daemon.

The supervisor owns a private IPC parent directory with no access for other users and no group write permission. Each lease gets a canonical, unique child directory in mode `0777` with a listening `model.sock` in mode `0666`. Only that leaf is mounted into its runtime. The runtime creates `gateway.sock` in mode `0666` for the supervisor to connect to, and the ancestor directory controls access on the host. Using these leaf/socket modes lets rootless mappings work without exposing those paths to other container instances.

The container has only its loopback network. Ingress travels from the supervisor through `gateway.sock` to port 8642. Inference goes through port 8643 to the supervisor's `model.sock`. The relay forwards bytes. The supervisor's model service authenticates and authorizes requests and controls upstream egress. The gateway has an empty toolset and includes the two reviewed reception skills directly in its system context.

Start returns after Docker starts the container. Probe `gateway.sock` for readiness and verify the authenticated tool inventory before serving callers. A single labelled volume named `<profile>-g<generation>` holds that generation's Hermes state. Its file lock permits one writer. Container names use the runtime instance UUID so stale stop calls cannot remove a replacement instance. Docker restart policy is disabled. The supervisor owns leases, health checks, restarts and IPC directory cleanup.

Stop by calling `python3 ops/hermes/runtime/launcher.py stop --instance <uuid> --profile <name> --generation <integer>`. Stop is idempotent and preserves the volume. The launcher verifies container labels before stopping and removes by immutable container ID. Generation retention and removal follow the supervisor's data policy.

## Supervisor process

Run one supervisor per shared socket and manifest directory. Give its service user exclusive write access to each directory and access to the dedicated local Docker daemon. Create a private journal directory in mode `0700`. Use supervisor-owned socket and manifest parent directories with no group write permission and no access for other users. Grant the Chintu app's designated group read and traversal access through the manifest and socket parents. Keep the journal and Docker socket outside the app container.

The supervisor config file accepts these fields. The image value below shows the digest format and must be replaced with the built runtime image's immutable ID or repository digest.

```json
{
  "journalDirectory": "/var/lib/chintu-hermes/journal",
  "socketDirectory": "/run/chintu-hermes/sockets",
  "manifestPath": "/run/chintu-hermes/manifest/runtimes.json",
  "image": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "capacity": 2
}
```

Give the supervisor process its private `DATABASE_URL` and `OPENROUTER_API_KEY`. Start it from the repository with Bun dependencies and the generated Prisma client present.

```sh
flock -n /run/chintu-hermes/supervisor.lock \
  bun --no-env-file ops/hermes/managed-supervisor.ts /etc/chintu-hermes/supervisor.json
```

Mount the socket and manifest directories into the Chintu app at the same absolute paths and configure `CHINTU_HERMES_RUNTIME_FILE=/run/chintu-hermes/manifest/runtimes.json`. The app connects through generation-specific gateway sockets. Only the supervisor launches containers and holds the per-instance model bearer. It removes a retired runtime's manifest entry before stopping it and holds a private journal until it has released the matching database lease. Keep supervisor logs and the manifest private.

Apply the verified binding and demand schema before starting the supervisor. It checks for trusted demand from the past five minutes. When capacity is full, a victim must have been ready for at least two minutes and have no recent request in the past minute or unexpired use for its exact runtime lease. A draining process occupies its slot until it stops. The aggregate operator report includes the number of claimable profiles with recent managed demand.
