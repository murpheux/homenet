# Diagnosing MCP Errors

The gateway (`softcraftgenia`, stock `cr.agentgateway.dev/agentgateway:v1.7.0`) fronts four MCP targets, all remote: `github` (`mcp-github:8082`), `terraform` (`mcp-terraform:8080`), `context7` (`mcp-context7:8080`) and `mslearn` (`https://learn.microsoft.com/api/mcp`). There are no stdio subprocesses in the gateway container, so binaries like `npx`/`uvx`/`node` are irrelevant.

An error such as `Version negotiation failed: the server answered the probe with HTTP 500` means the gateway reached a target but its initial MCP handshake failed.

## Step 1: Gateway logs — config error or per-target failure?

```bash
docker --context=murpheux-scarlet service logs softcraftgenia --tail 200 2>&1 | grep -i "mcp\|error\|warn"
```

Distinguish two classes:
- **Gateway-level config errors** — the gateway itself fails to load/start (restarts, task `Failed`, config parse/validation errors, fatal `SESSION_KEY` error). Nothing works until fixed; see "Current gateway issues" below.
- **Per-target connect failures** — the gateway is up, but log lines name one target (connect/retry errors, handshake HTTP errors). Only that target's tools are missing; go to Step 2 for that service.

---

## Step 2: Per-service state

```bash
docker --context=murpheux-scarlet service ps mcp-github --no-trunc
docker --context=murpheux-scarlet service ps mcp-terraform --no-trunc
docker --context=murpheux-scarlet service ps mcp-context7 --no-trunc
```

Look for `Failed`/`Rejected` tasks and their error (image pull, restart loops). Then each service's own logs:

```bash
docker --context=murpheux-scarlet service logs mcp-github --tail 100
docker --context=murpheux-scarlet service logs mcp-terraform --tail 100
docker --context=murpheux-scarlet service logs mcp-context7 --tail 100
```

`mslearn` is external: no service to inspect; test it from the gateway task instead (Step 3).

---

## Step 3: Reachability from inside `mcp-net`

`mcp-net` is not `attachable`, so run probes inside an existing task (or `docker run --network container:<id>`), not a fresh container.

```bash
TASK=$(docker --context=murpheux-scarlet ps --filter name=softcraftgenia -q | head -1)

# DNS
docker --context=murpheux-scarlet exec $TASK nslookup mcp-github
docker --context=murpheux-scarlet exec $TASK nslookup mcp-terraform
docker --context=murpheux-scarlet exec $TASK nslookup mcp-context7

# HTTP (a bare GET may return 4xx/406, which still proves the route is reachable)
docker --context=murpheux-scarlet exec $TASK curl -v http://mcp-github:8082/mcp
docker --context=murpheux-scarlet exec $TASK curl -v http://mcp-terraform:8080/mcp
docker --context=murpheux-scarlet exec $TASK curl -v http://mcp-context7:8080/mcp
```

If the gateway image lacks `curl`/`nslookup`, run the probe from a task of another service on `mcp-net` that has them. Run these on the node hosting the task (`docker service ps` shows which).

---

## Step 4: Failure taxonomy

| Symptom | Likely cause | Fix |
|---|---|---|
| Client gets `401` from `/mcp` | Client omitted `Authorization: Bearer $AGENTGATEWAY_API_KEY` | Configure the client header (see below) |
| `github` target: upstream `401`/`403` | `GITHUB_PAT` missing, empty or invalid; the gateway injects it via `policies.backendAuth.key` | Check `TF_VAR_github_pat` / 1Password `github-pat`, then `make plan && make apply` |
| `terraform` target: auth errors in `mcp-terraform` logs | `TERRAFORM_CLOUD_TOKEN` missing or invalid | Check `TF_VAR_terraform_cloud_token` / `terraform-cloud-api-token`, re-apply |
| `context7` failing | No credentials needed; look at service state and logs (Step 2) | Fix per the service error |
| `mslearn` failing | External endpoint unreachable from the gateway, or it rejected the request | Probe from the gateway task (Step 3); check outbound DNS/egress |
| DNS fails for `mcp-*` (`Host not found`) | Service or gateway not attached to `mcp-net` | Confirm both are on `mcp-net` in `main.tf`; re-apply |
| Task `Rejected`/`Failed`, pull error | Pinned image digest (`repo:latest@sha256:…` in `main.tf`) is no longer pullable or not reachable from the node | Verify the digest exists in the registry; update the pin deliberately |
| Gateway fails at startup / warning about session IDs | `SESSION_KEY` unset or malformed | See the session-key sections below |
| Handshake HTTP 500 | Target started but erroring | Read that service's logs (Step 2); check its env vars with `docker service inspect <svc>` (never paste secret values) |

---

## Current gateway (`/mcp`) issues

### 401 on `/mcp`

The multiplexed `/mcp` endpoint requires the gateway key. A client that omits the `Authorization` header gets `401`. Fix: configure the client to send `Authorization: Bearer $AGENTGATEWAY_API_KEY` (the same key as `/v1`).

### Warning: `no session key configured; MCP session IDs are not encrypted`

`SESSION_KEY` isn't set in the container. The gateway continues, but MCP session IDs are unencrypted. Fix: create the 1Password item `agentgateway-session-key` (README, "MCP session key"), add `TF_VAR_session_key` to `op.env`, then `make check-secrets && make plan && make apply`.

### Startup failure after setting `SESSION_KEY`

`SESSION_KEY` must be exactly 64 hex chars; an empty or malformed value is a fatal config-load error. Check with `make logs`, and verify the stored value:

```zsh
op read "op://private/agentgateway-session-key/password" | grep -Eqx '[0-9a-f]{64}' && echo "64 hex OK"
```

If it fails, regenerate with `openssl rand -hex 32`, update the item, then `make apply`.

---

## What to Send Me

Run and share (redact secret values):

```bash
# 1. Gateway logs (config error vs per-target failure)
docker --context=murpheux-scarlet service logs softcraftgenia --tail 200 2>&1 | grep -i "mcp\|error\|warn"

# 2. Per-service state
docker --context=murpheux-scarlet service ps mcp-github mcp-terraform mcp-context7 --no-trunc

# 3. Per-service logs
docker --context=murpheux-scarlet service logs mcp-github --tail 100
docker --context=murpheux-scarlet service logs mcp-terraform --tail 100
docker --context=murpheux-scarlet service logs mcp-context7 --tail 100

# 4. Reachability from the gateway task: DNS + curl per service (Step 3), and the HTTP status of an authenticated /mcp initialize (BUILD_AND_DEPLOY.md Step 4e)
```
