# Build & Deploy Guide

Step-by-step guide to deploy and verify the agentgateway stack and its four MCP targets (3 remote HTTP services + 1 hosted).

---

## Overview

| MCP | Type | Deployment | Image / endpoint | Status |
|-----|------|-----------|------------------|--------|
| GitHub (`github`) | Remote HTTP | Swarm service `mcp-github` | `murpheux/github-mcp-server` | ✅ |
| Terraform (`terraform`) | Remote HTTP | Swarm service `mcp-terraform` | `murpheux/terraform-mcp-server` | ✅ |
| Context7 (`context7`) | Remote HTTP | Swarm service `mcp-context7` | `ghcr.io/lrstanley/context7-http` | ✅ |
| Microsoft Learn (`mslearn`) | Remote-hosted | External API | `https://learn.microsoft.com/api/mcp` | ✅ No deployment needed |

---

## Phase 1: Images

Nothing is built for this deployment; every image is prebuilt and pinned.

- **Gateway** (`softcraftgenia`): the stock image `cr.agentgateway.dev/agentgateway:v1.7.0`, pinned by tag.
- **MCP services**: `murpheux/github-mcp-server`, `murpheux/terraform-mcp-server` and `ghcr.io/lrstanley/context7-http` are pinned by digest in `main.tf` (`repo:latest@sha256:…`), so a moved tag cannot silently redeploy a service.

`Dockerfile.agentgateway` (which installs `python3`/`uv`) is **not used** by this deployment. It exists only in case the commented-out `awsdocs` stdio target is ever revived; that target is not deployed and not planned.

---

## Phase 2: Ensure 1Password Secrets Exist

Before applying Terraform, verify all credentials are in 1Password:

```bash
# Check which secrets exist
op vault list --vault private | grep -i agent-gateway

# Expected entries:
# - agent-gateway-api-key (with sub-items: openclaw-gw-user, opencode-gw-user, ai-asst-gw-user)
# - claude-agentgw-wp-api-key (Anthropic key)
# - github-pat (GitHub token)
# - terraform-cloud-api-token (Terraform Cloud token)
# - agentgateway-session-key (64 hex chars, `openssl rand -hex 32`)
```

If any are missing, create them:

```bash
# Example: Create Terraform Cloud token
op item create --category password \
  --title "terraform-cloud-api-token" \
  --vault private \
  --generate-password

# Or set your own token (paste when prompted)
op item create --category password \
  --title "terraform-cloud-api-token" \
  --vault private
```

---

## Phase 3: Deploy to Swarm

### Step 3a: Verify op.env references

Check that all credentials are mapped in `op.env`:

```bash
cat agentgateway/op.env | grep "^export TF_VAR"
```

Expected (a subset; `op.env` also holds the other provider keys and gateway keys):
```
export TF_VAR_anthropic_api_key              = "op://private/claude-agentgw-wp-api-key/password"
export TF_VAR_github_pat                     = "op://private/github-pat/token"
export TF_VAR_terraform_cloud_token          = "op://private/terraform-cloud-api-token/password"
# Optional but recommended: MCP session-ID encryption (64 hex chars)
export TF_VAR_session_key                    = "op://private/agentgateway-session-key/password"
```

### Step 3b: Plan deployment

```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway

op run --env-file=op.env -- terraform plan
```

Review the output:
- ✅ 1 docker_service (agentgateway) updated (only if image or config changed)
- ✅ 3 docker_service created (mcp-github, mcp-terraform, mcp-context7)
- ⚠️ Check for any unexpected changes

### Step 3c: Apply deployment

```bash
op run --env-file=op.env -- terraform apply
```

When prompted, review the changes and type `yes`.

**Expected output:**
```
docker_service.agentgateway: Modifying...
docker_service.agentgateway: Modifications complete
docker_service.mcp_github: Creating...
docker_service.mcp_terraform: Creating...
docker_service.mcp_context7: Creating...
Apply complete!
```

---

## Phase 4: Verify Deployment

### Step 4a: Check services are running

```bash
docker --context=murpheux-scarlet service ls
```

Expected output:
```
ID            NAME              MODE        REPLICAS  IMAGE
abc123        softcraftgenia    replicated  1/1       cr.agentgateway.dev/agentgateway:v1.7.0
def456        mcp-github        replicated  1/1       murpheux/github-mcp-server:latest@sha256:…
ghi789        mcp-terraform     replicated  1/1       murpheux/terraform-mcp-server:latest@sha256:…
jkl012        mcp-context7      replicated  1/1       ghcr.io/lrstanley/context7-http:latest@sha256:…
```

### Step 4b: Check no crash loops

```bash
docker --context=murpheux-scarlet service ps softcraftgenia
docker --context=murpheux-scarlet service ps mcp-github
docker --context=murpheux-scarlet service ps mcp-terraform
docker --context=murpheux-scarlet service ps mcp-context7
```

Each task should show:
```
ID            NAME              STATE     CURRENT STATE     ERROR
abc123        softcraftgenia.1  Running   Running 2 mins
```

If `STATE` is `Failed` or error messages appear → check logs (see Troubleshooting).

### Step 4c: Check agentgateway logs for MCP errors

```bash
docker --context=murpheux-scarlet service logs softcraftgenia --tail 100 | grep -i "mcp\|error\|warn\|version"
```

Expected: No "HTTP 500", "Version negotiation failed", or "failed to start".

If you see errors, check Troubleshooting section.

### Step 4d: Verify MCP connectivity

Test from agentgateway container:

```bash
# Get a task ID
TASK=$(docker --context=murpheux-scarlet service ps softcraftgenia --no-trunc | tail -1 | awk '{print $1}')

# Test DNS resolution
docker --context=murpheux-scarlet exec $TASK nslookup mcp-github

# Test HTTP connectivity to each MCP (streamable HTTP on /mcp; run from any container on mcp-net;
# a bare GET may return 4xx/406, which still proves the route is reachable)
docker --context=murpheux-scarlet exec $TASK curl -v http://mcp-github:8082/mcp
docker --context=murpheux-scarlet exec $TASK curl -v http://mcp-terraform:8080/mcp
docker --context=murpheux-scarlet exec $TASK curl -v http://mcp-context7:8080/mcp

```

### Step 4e: Verify the multiplexed `/mcp` endpoint

Without a key, expect `401`:

```zsh
curl -sk -o /dev/null -w '%{http_code}\n' -X POST https://scarlet:9443/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}'
```

With the gateway key, expect `200` and an `Mcp-Session-Id` response header:

```zsh
curl -sk -D - -o /dev/null -X POST https://scarlet:9443/mcp \
  -H "Authorization: Bearer $AGENTGATEWAY_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  | grep -iE '^HTTP|^mcp-session-id'
```

---

## Phase 5: Test MCP Functionality

MCP is stateful: send `initialize` first, capture `Mcp-Session-Id`, then send it on every later request.

```zsh
H=(-H "Authorization: Bearer $AGENTGATEWAY_API_KEY" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream')

# 1. initialize, capture the session id
SID=$(curl -sk -D - -o /dev/null -X POST https://scarlet:9443/mcp "${H[@]}" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  | awk 'tolower($1)=="mcp-session-id:"{print $2}' | tr -d '\r')

# 2. tools/list with both Authorization and Mcp-Session-Id
curl -sk -X POST https://scarlet:9443/mcp "${H[@]}" -H "Mcp-Session-Id: $SID" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
```

Tool names are namespaced `<target>_<tool>` (for example `github_…`, `terraform_…`, `context7_…`, `mslearn_…`). The number of tools is not fixed and changes with upstream releases. The response may arrive as an SSE `data:` line.

The same gateway key gates both `/v1` and `/mcp`; requests without it get 401 on either.

Optionally scan the gateway logs for per-target errors:

```bash
docker --context=murpheux-scarlet service logs softcraftgenia --tail 200 | grep -i "mcp\|error\|warn"
```

---

## Troubleshooting

### Services won't start

**Symptom:** `docker service ps mcp-github` shows `Failed` state

**Solution:**
```bash
# Check error message
docker --context=murpheux-scarlet service logs mcp-github --tail 50

# Common causes:
# - Image not pullable: check the digest pinned in main.tf still exists in the registry
# - Not on the mcp-net overlay: the services publish no ports and rely on it for DNS
# - Image pull timeout: Wait 1 minute and check again
```

### MCP unreachable from agentgateway

**Symptom:** agentgateway logs show "Connect refused" or "Host not found"

**Solution:**
```bash
# 1. Verify service is running
docker --context=murpheux-scarlet service ls | grep mcp-

# 2. Check DNS from agentgateway container
TASK=$(docker --context=murpheux-scarlet service ps softcraftgenia --no-trunc | tail -1 | awk '{print $1}')
docker --context=murpheux-scarlet exec $TASK nslookup mcp-github

# 3. Check if port is listening
docker --context=murpheux-scarlet exec $TASK curl -v http://mcp-github:8082/

# If DNS fails: Swarm overlay network issue, restart services
# If port doesn't respond: MCP process crashed inside container
```

### HTTP 500 errors from MCP

**Symptom:** agentgateway logs: "Version negotiation failed: HTTP 500"

**Solution:**
```bash
# Check MCP service logs for the actual error
docker --context=murpheux-scarlet service logs mcp-github --tail 100

# Common causes:
# - Missing environment variables (GITHUB_PAT, etc.)
# - MCP binary not in image
# - Wrong command-line arguments

# Check if env vars are set
docker --context=murpheux-scarlet service inspect mcp-github | jq '.Spec.TaskTemplate.ContainerSpec.Env'
```

### Historical: custom image / `uvx` errors

Only relevant if the `awsdocs` stdio target is revived using `Dockerfile.agentgateway`. The deployed stock image has no `uvx`, and no active target needs it.

---

## Rollback (if needed)

Revert the change in `main.tf` / `agentgateway.yaml` (for example restore the previous digest via git), then:

```bash
op run --env-file=op.env -- terraform plan
op run --env-file=op.env -- terraform apply
```

---

## Summary

After completing all phases:

✅ Gateway on the stock `v1.7.0` image  
✅ Four MCP targets configured in agentgateway.yaml: `github`, `terraform`, `context7`, `mslearn`  
✅ 3 HTTP MCP services running on Swarm (`mcp-net`)  
✅ Microsoft Learn MCP accessible as remote endpoint  
✅ `/mcp` returns 401 without the gateway key and a namespaced tool list with it  

---

**Reference Files:**
- `Dockerfile.agentgateway` — not used; only for the commented-out `awsdocs` stdio target
- `agentgateway.yaml` — MCP configuration
- `main.tf` — Terraform service definitions
- `op.env` — 1Password credential mappings
- `OPTION_B_ARCHITECTURE.md` — Original design note (historical)
