# OpenClaw (Terraform)

Flat, module-free deployment of OpenClaw to the HomeNet Docker Swarm. State lives in HCP Terraform (org `softcraft`,
workspace `homenet-openclaw`). The legacy `modules/` directory is no longer referenced by the root config.

## Overview

OpenClaw is an AI agent gateway (`coollabsio/openclaw:latest`) serving its gateway on port
18789. It runs as a Swarm service pinned to `softcraftgru` (the `target_node`; `scarlet` is the manager, 10.10.2.80) so it is restarted and
rescheduled by the cluster, with data on a local volume pinned to `softcraftgru` and
credentials injected from 1Password at run time.

Resources: overlay network `openclaw-net`, service `softcraftra` (local volume `openclaw_state` is created by Swarm on the target node),
the mandatory `browser` sidecar service (Chromium + noVNC) and its local volume `openclaw_browser_state` (both created by Swarm on `softcraftgru`).

### Provider gate (why `OPENAI_API_KEY` is set)

The image's `configure.js`/`entrypoint.sh` exit 1 ("No AI provider API key set") unless at least one
**recognised** provider env var is present (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, ...).
`AGENTGATEWAY_API_KEY` and `OPENAI_COMPATIBLE_*` are not recognised, so they do not satisfy the gate. Terraform therefore
sets `OPENAI_API_KEY` to the literal `gate`, a non-secret presence marker that must never be a real credential (so the gateway key is never sent to api.openai.com); the real key stays in `AGENTGATEWAY_API_KEY`. `OPENCLAW_PRIMARY_MODEL` pins the primary model before the image's auto-selection.
The actual model provider is declared in `OPENCLAW_CONFIG_JSON`: `models.providers.agentgateway` (`baseUrl` = `base_url`,
`api = openai-completions`, `apiKey = ${AGENTGATEWAY_API_KEY}` expanded at runtime, `mode = merge`, full model list from the tracked config, model = `model`) and
`agents.defaults.model.primary = agentgateway/<model>`, so a fresh volume has a working model.

### Internal HTTP port

nginx inside the container listens on `PORT` = `18080` (`local.internal_http_port`, container-internal, not published; only 18789 is).
The image honours `PORT` (`listen ${PORT:-8080}`, and its own Dockerfile healthcheck uses `${PORT:-8080}`), so overriding it
needs no rebuild. The openclaw healthcheck probes the gateway on 18789 and `http://localhost:18080/browser/` (`curl -sf`, so a 502
from a dead browser upstream fails the check).

### Browser sidecar

The image's generated nginx config has an unconditional `location /browser/ { proxy_pass http://browser:3000/; }`; nginx resolves
upstreams at startup and exits with `host not found in upstream "browser"` if no such service exists. Terraform deploys
service `browser` (`browser_image`, default `coollabsio/openclaw-browser:latest`) on `openclaw-net`, pinned to `target_node`,
with a 2 GiB `/dev/shm` tmpfs and the Chromium profile in local volume `openclaw_browser_state` (`/config`). The service name must stay
`browser` (overlay DNS). Swarm has no `depends_on`: if openclaw starts first it restarts until `browser` resolves. openclaw gets
`BROWSER_CDP_URL=http://browser:9223` (the sidecar's CDP proxy); the sidecar health check probes Chromium directly on 9222.

## Prerequisites

- Docker Swarm up; `medusa` is the client, `scarlet` the manager; Docker context `murpheux-scarlet` configured.
- Node `softcraftgru` (the `target_node`) is in the swarm; the ~6GB image is pulled there on first deploy.
- 1Password CLI (`op`) signed in; `terraform >= 1.15.7`.

## Setup

```zsh
cd openclaw
cp op.env.example op.env
# edit op.env: point the op:// refs at your vault/item/field
make init
make check-secrets
```

## Usage

```zsh
make plan      # preview
make apply     # deploy (auto-approve)
make status    # service ps --no-trunc (failure reasons)
make logs      # last 200 log lines
make destroy   # remove; prompts for "yes"
```

Access: `http://localhost:18789` from medusa is NOT automatic (the service runs on the swarm);
use `http://scarlet:18789` (the task runs on `softcraftgru`, but ingress routes any node address to it). Authenticate with the gateway token.

`make destroy` removes both services and the network. The local volume on the target node is kept, but any
unsaved runtime state is lost and the gateway goes offline.

## Configuration

`.openclaw/openclaw.json` is the source of truth for the gateway and telemetry settings.
Terraform reads it on every plan/apply (`file()` + `jsondecode()`), so edits to the file flow
into the deployment. Missing keys fall back to defaults (`try()`).

| Setting | openclaw.json key | Fallback | Override variable |
|---|---|---|---|
| Port | `gateway.port` | 18789 | `gateway_port` |
| Bind | `gateway.bind` | `lan` | `gateway_bind` |
| Auth mode | `gateway.auth.mode` | `token` | `gateway_auth_mode` |
| Telemetry | `telemetry.enabled` | `false` | `telemetry_enabled` |
| Token (sensitive, hashed) | `gateway.auth.token` (fallback seed only) | none | `gateway_token` |

Variables default to `null`; when set (e.g. `TF_VAR_gateway_port=...` in `op.env`) they override
the file without modifying it. Always variable-driven, never in the file: `agentgateway_api_key`
(1Password only). Deployment variables (all defaulted): `service_name`, `image`, `target_node`, `volume_name`, `browser_image`, `browser_volume_name`, `model`, `base_url`, `extra_ca_certs_path`, `access_host`.

The first start bootstraps a python venv and linuxbrew into `/data`, so the healthcheck `start_period` is 15m (a short one would let Swarm mark the task unhealthy and restart it mid-bootstrap) and
updates use `failure_action = "pause"` (failed tasks and logs stay inspectable; `docker service update` or re-apply to resume).

Gateway TLS is self-signed: put the CA in the volume (e.g. `/data/certs/ca.pem`) and set `extra_ca_certs_path` to
that path (`NODE_EXTRA_CA_CERTS`). Verification is never disabled.

Example: set `gateway.port` to `18790` in `.openclaw/openclaw.json`, run `make plan`: it shows the
service port, health check and config JSON changing. Revert the edit and `make plan` shows no changes.

### Gateway token

The deployed image rejects gateway tokens containing anything outside `A-Z a-z 0-9 . _ ~ -`, and the
1Password item (`op://homenet-openclaw/gateway-token/password`) is intentionally NOT rotated. So the effective
token is DERIVED, not the raw 1Password value:

```
OPENCLAW_GATEWAY_TOKEN = sha256(trimspace(<1Password password>))   # 64 lowercase hex chars, deterministic
```

- Source: `TF_VAR_gateway_token` (from `op.env`) wins; otherwise `gateway.auth.token` from openclaw.json is used as a fallback
  seed (and hashed the same way). The raw value is never put in the service env or config.
- Same input gives the same token on every apply. Changing the 1Password value changes the token.
- Clients must use the derived token. On macOS:

  ```zsh
  printf '%s' '<password>' | shasum -a 256 | cut -d' ' -f1
  ```

  (`trimspace` strips leading/trailing whitespace, so strip a trailing newline from the value too; `printf '%s'` adds none.)
- The derived token is marked sensitive (redacted in plan/apply output) but is still stored in state and visible via
  `docker service inspect`.

## Troubleshooting

```zsh
docker --context murpheux-scarlet service ps softcraftra --no-trunc   # failure reasons first
docker --context murpheux-scarlet service logs -f softcraftra
docker --context murpheux-scarlet service ps browser --no-trunc      # sidecar must be running or openclaw exits (nginx upstream)
docker --context murpheux-scarlet service inspect softcraftra --pretty   # mounts / volume source
docker --context murpheux-scarlet volume inspect openclaw_state   # run on the node hosting the task
curl -sv http://scarlet:18789/ -o /dev/null                          # gateway connectivity
# post-apply: verify the generated config. The container lives on softcraftgru, so run this against that node's
# docker endpoint (swarm exec only reaches local containers); <task> = container name from `docker ps` there
docker --context murpheux-scarlet exec <task-container> cat /data/.openclaw/openclaw.json
# must show models.providers.agentgateway and agents.defaults.model.primary = agentgateway/<model>
# NOTE: jq is NOT installed in the image; parse with node instead:
docker --context murpheux-scarlet exec <task-container> node -e 'const c=require("/data/.openclaw/openclaw.json");const p=c.models.providers.agentgateway;console.log(p.baseUrl,p.api,!!p.apiKey,p.models.length,c.agents.defaults.model.primary)'
# expected: https://10.10.2.80:9443/v1 openai-completions true 4 agentgateway/deepseek-flash
```

- Volumes are per node: the task is pinned to `target_node`; changing it starts with an empty volume.

## Secrets handling

- **WARNING:** `.openclaw/openclaw.json` is git-tracked and currently contains live secrets: `gateway.auth.token` (gateway token) and `channels.telegram.botToken` (Telegram bot token). The Telegram token must still be rotated and both moved to `op://`/store references (as the other channels already do); until then treat the repo as exposed. The gateway token in the file is now only a fallback seed (hashed, not the effective token), but it is still a live secret in git.
- Everything else is injected as sensitive Terraform variables sourced from 1Password via `op run`. `OPENAI_API_KEY` is the literal non-secret `gate` (provider-allowlist marker only); the real key is `AGENTGATEWAY_API_KEY`.
- `make check-secrets` reports shape only (length, whitespace, duplicates), never values.
- `op.env`, `.env` and any local state are git-ignored. Terraform state (HCP workspace) contains the env values in plaintext: restrict workspace access.
- Service env vars are visible to anyone with `docker service inspect` on the manager.

## Workspace files

`workspace/*.md` (`AGENTS.md`, `IDENTITY.md`, `SOUL.md`, `USER.md`) are delivered to the agent workspace
(`var.workspace_dir`, default `/data/workspace`) as read-only Swarm configs (`docker_config.workspace`), mounted
over the `/data` volume with mode 0444. The agent and Control UI cannot edit them: change the file in the repo,
then `make plan && make apply` (the config name includes a content hash; the task restarts, stop-first).
Contents are stored in Swarm cluster state, so keep secrets out of these files. Add or remove files via `workspace_files`.
Verify: `docker exec <task container> ls -l /data/workspace`.
