# Build & Deploy Guide: Option B MCPs

Complete step-by-step guide to build, deploy, and test all MCPs (5 total: 3 remote HTTP + 1 stdio + 1 hosted).

---

## Overview

| MCP | Type | Deployment | Status |
|-----|------|-----------|--------|
| GitHub | Remote HTTP | Separate Swarm service | 📋 TODO |
| Terraform | Remote HTTP | Separate Swarm service | 📋 TODO |
| Context7 | Remote HTTP | Separate Swarm service | 📋 TODO |
| AWS Docs | stdio | In agentgateway container | ✅ Included (custom image) |
| Microsoft Learn | Remote-hosted | External API | ✅ No deployment needed |

---

## Phase 1: Build Custom agentgateway Image

The stock agentgateway image (`cr.agentgateway.dev/agentgateway:v1.7.0`) is minimal and lacks:
- Python 3
- uv (Python package runner)

We need these for the **AWS Docs MCP** (`uvx awslabs.aws-documentation-mcp-server`).

### Step 1a: Build locally

```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway

# Build the custom image with Python + uvx
docker build \
  --file Dockerfile.agentgateway \
  --tag cr.agentgateway.dev/agentgateway:v1.7.0-custom \
  .
```

**What happens:**
- Pulls `cr.agentgateway.dev/agentgateway:v1.7.0`
- Installs `python3`, `py3-pip`, `curl`
- Installs `uv` tool from https://astral.sh/uv/
- Verifies both are available
- Keeps original agentgateway as entrypoint

**Expected output:**
```
 => exporting to image
 => => exporting layers
 => => writing image sha256:abc123...
 => => naming to cr.agentgateway.dev/agentgateway:v1.7.0-custom

✅ Build successful
agentgateway v1.7.0
uv 0.4.14
```

### Step 1b: Push to registry

```bash
docker push cr.agentgateway.dev/agentgateway:v1.7.0-custom
```

Or use the automated script:

```bash
bash scripts/build-custom-agentgateway.sh cr.agentgateway.dev v1.7.0-custom
```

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

Expected:
```
export TF_VAR_anthropic_api_key              = "op://private/claude-agentgw-wp-api-key/password"
export TF_VAR_github_pat                     = "op://private/github-pat/token"
export TF_VAR_terraform_cloud_token          = "op://private/terraform-cloud-api-token/password"
```

### Step 3b: Plan deployment

```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway

op run --env-file=op.env -- terraform plan
```

Review the output:
- ✅ 1 docker_service (agentgateway) updated (image → v1.7.0-custom)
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
abc123        softcraftgenia    replicated  1/1       cr.agentgateway.dev/agentgateway:v1.7.0-custom
def456        mcp-github        replicated  1/1       cr.agentgateway.dev/github-mcp-server:latest
ghi789        mcp-terraform     replicated  1/1       cr.agentgateway.dev/terraform-mcp-server:latest
jkl012        mcp-context7      replicated  1/1       cr.agentgateway.dev/context7-http:latest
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

# Test AWS Docs MCP (stdio, should be available in agentgateway process)
docker --context=murpheux-scarlet exec $TASK uvx --version
```

---

## Phase 5: Test MCP Functionality

Once services are running, test actual MCP availability:

### Option A: Via agentgateway API

```bash
# Test that MCPs are listed and available
curl -X POST https://scarlet:9443/v1/mcp/list-tools \
  -H "Authorization: Bearer <your-api-key>" \
  -H "Content-Type: application/json" \
  -d '{}'

# Expected response includes tools from all 5 MCPs
```

Note: the same gateway key (`AGENTGATEWAY_API_KEY`, sent as `Authorization: Bearer $AGENTGATEWAY_API_KEY`) now gates both `/v1` and the multiplexed `/mcp` endpoint; requests without it get 401 on either.

### Option B: Check agentgateway logs for successful initialization

```bash
docker --context=murpheux-scarlet service logs softcraftgenia | grep -i "mcp.*initialized\|success\|ready"
```

Expected messages (one per MCP):
```
mcp: github initialized successfully
mcp: terraform initialized successfully
mcp: context7 initialized successfully
mcp: mslearn initialized successfully
mcp: awsdocs initialized successfully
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
# - Image not found: Push the image first (Phase 1b)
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

### Custom agentgateway image won't build

**Symptom:** Docker build error "Failed to pull image", "command not found"

**Solution:**
```bash
# Verify base image is accessible
docker pull cr.agentgateway.dev/agentgateway:v1.7.0

# Check Docker daemon can reach Alpine repositories
docker run --rm alpine apk update

# Rebuild with verbose output
docker build \
  --file Dockerfile.agentgateway \
  --tag cr.agentgateway.dev/agentgateway:v1.7.0-custom \
  --progress=plain \
  . 2>&1 | tail -100
```

### uvx not found in agentgateway

**Symptom:** agentgateway logs: "uvx: command not found"

**Solution:**
```bash
# 1. Verify custom image was deployed
docker --context=murpheux-scarlet service inspect softcraftgenia | jq '.Spec.TaskTemplate.ContainerSpec.Image'
# Should output: cr.agentgateway.dev/agentgateway:v1.7.0-custom

# 2. Verify uvx is in the image
docker run --rm cr.agentgateway.dev/agentgateway:v1.7.0-custom which uvx

# 3. If missing, rebuild and re-push the custom image
bash scripts/build-custom-agentgateway.sh
docker push cr.agentgateway.dev/agentgateway:v1.7.0-custom

# 4. Force service to pull new image
docker --context=murpheux-scarlet service update --force-update softcraftgenia
```

---

## Rollback (if needed)

If anything breaks, revert to the stock image:

```bash
# Edit main.tf: change image back to v1.7.0
sed -i 's|v1.7.0-custom|v1.7.0|g' main.tf

# Revert deployment
op run --env-file=op.env -- terraform apply

# This will remove all MCP services and revert agentgateway to stock image
```

---

## Summary

After completing all phases:

✅ Custom agentgateway image with Python + uvx built and pushed  
✅ All 5 MCPs configured in agentgateway.yaml  
✅ 3 HTTP MCP services running on Swarm  
✅ AWS Docs MCP available as stdio subprocess  
✅ Microsoft Learn MCP accessible as remote endpoint  

**Next:** Test MCP functionality with real queries and monitor logs for any issues.

---

**Reference Files:**
- `Dockerfile.agentgateway` — Custom image definition
- `agentgateway.yaml` — MCP configuration
- `main.tf` — Terraform service definitions
- `op.env` — 1Password credential mappings
- `OPTION_B_ARCHITECTURE.md` — Detailed architecture documentation
