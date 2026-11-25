# OpenClaw (Terraform)

Flat, module-free deployment of OpenClaw to the HomeNet Docker Swarm. State lives in HCP Terraform (org `softcraft`,
workspace `homenet-openclaw`). The legacy `modules/` directory is no longer referenced by the root config.

## Overview

OpenClaw is an AI agent gateway (`coollabsio/openclaw:latest`) serving its gateway on port
18789. It runs as a Swarm service on `scarlet` (manager, 10.10.2.80) so it is restarted and
rescheduled by the cluster, with data on an NFS volume from `medusa` (10.10.2.100) and
credentials injected from 1Password at run time.

Resources: NFS-backed volume `openclaw_data_nfs`, overlay network `openclaw-net`, service `openclaw`.

## Prerequisites

- Docker Swarm up; `medusa` is the client, `scarlet` the manager; Docker context `murpheux-scarlet` configured.
- NFS export on medusa allowing the swarm nodes, with `docker_volumes/openclaw` already created.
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
make destroy   # remove; prompts for "yes"
```

Access: `http://localhost:18789` from medusa is NOT automatic (the service runs on the swarm);
use `http://scarlet:18789` (or any node address; ingress routes it). Authenticate with the gateway token.

`make destroy` removes the service and network. Data on the NFS export is kept, but any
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
| Token (sensitive) | `gateway.auth.token` | none | `gateway_token` |

Variables default to `null`; when set (e.g. `TF_VAR_gateway_port=...` in `op.env`) they override
the file without modifying it. Always variable-driven, never in the file: `agentgateway_api_key`
(1Password only) and `nfs_server_ip`, `nfs_base_path`, `nfs_mount_opts`.

Example: set `gateway.port` to `18790` in `.openclaw/openclaw.json`, run `make plan`: it shows the
service port, health check and config JSON changing. Revert the edit and `make plan` shows no changes.

### Gateway token

- If `gateway.auth.token` is in openclaw.json, Terraform uses it.
- If `TF_VAR_gateway_token` is set via `op.env`, it overrides the file. Prefer this: keep the
  token out of the file.
- The value is marked sensitive and is redacted in plan/apply output. It is still stored in state
  and visible via `docker service inspect`.
- Do not commit a real token in openclaw.json (the file is tracked in git); rotate any token
  that has been committed.

## Troubleshooting

```zsh
docker --context murpheux-scarlet service ps openclaw --no-trunc   # failure reasons first
docker --context murpheux-scarlet service logs -f openclaw
docker --context murpheux-scarlet service inspect openclaw --pretty   # mounts / volume source
docker --context murpheux-scarlet volume inspect openclaw_data_nfs   # run on the node hosting the task
curl -sv http://scarlet:18789/ -o /dev/null                          # gateway connectivity
```

- NFS mount errors: check `showmount -e medusa`, that the export allows the node, and that the `openclaw` directory exists.
- Volumes are per node; if the task moves, the volume is created on the new node from the same NFS path.

## Secrets handling

- Secrets exist only as sensitive Terraform variables sourced from 1Password via `op run`; none are in code.
- `make check-secrets` reports shape only (length, whitespace, duplicates), never values.
- `op.env`, `.env` and any local state are git-ignored. Terraform state (HCP workspace) contains the env values in plaintext: restrict workspace access.
- Service env vars are visible to anyone with `docker service inspect` on the manager.
