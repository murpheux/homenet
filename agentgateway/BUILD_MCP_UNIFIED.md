# Building and Deploying mcp-unified

This guide walks through building the mcp-unified Docker image and deploying it to your Swarm cluster.

## Overview

**mcp-unified** is a single Docker container that runs 6 enabled MCPs (azure disabled) as stdio subprocesses with pm2 lifecycle management:

| Port | MCP | Command |
|------|-----|---------|
| 8088 | filesystem | `npx @modelcontextprotocol/server-filesystem` |
| 8089 | drawio | `npx @drawio/mcp` |
| 8090 | awsdocs | `awslabs.aws-documentation-mcp-server==1.1.30` (baked via `uv tool install`, mcp==1.30.0) |
| 8091 | onepassword | `onepassword-mcp-server@0.5.4` (readonly) |
| 8092 | docker | `mcp-server-docker==0.2.1` (baked via `uv tool install`, mcp==1.30.0) |
| 8093 | gcp | `npx -y gcp-mcp` |
| 8094 | azure | `npx -y @azure-devops/mcp@latest` |

Each MCP is exposed as an HTTP endpoint via stdio→HTTP bridges (mcp-bridge.js).

---

## Prerequisites

1. **1Password Service Account** token (for onepassword MCP)
   - Create in 1Password Web Vault → Settings → Integrations → Developer Vault Access
   - Store in 1Password item: `op://private/op-service-account-token/token`
   - Or adjust path in `op.env`

2. **Docker** (for building the image locally)
   ```bash
   docker --version  # Verify installed
   ```

3. **Terraform** and **op CLI** (for deploying to Swarm)
   ```bash
   terraform version  # >= 1.15.7
   op --version       # signed in with `op auth login`
   ```

---

## Step 1: Validate Configuration

```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway

bash scripts/validate-mcp-unified.sh
```

**Expected output:**
```
=== mcp-unified Validation ===

1. Checking Docker files...
✓ Dockerfile exists
✓ orchestrator.js exists
✓ mcp-bridge.js exists
✓ package.json exists

2. Checking Terraform config...
✓ op_service_account_token variable defined
✓ docker_service.mcp_unified defined

3. Checking agentgateway.yaml targets...
✓ Target 'filesystem' defined
✓ Target 'drawio' defined
...

4. Checking op.env...
✓ OP_SERVICE_ACCOUNT_TOKEN reference in op.env

5. Validating YAML syntax...
✓ YAML syntax valid

=== All Checks Passed ===
```

If any checks fail, fix them before proceeding.

---

## Step 2: Build Docker Image (Local)

```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway/mcp-servers/mcp-unified

# Build the image
docker build -t murpheux/mcp-unified:latest .

# Expected build output:
# - Installs Node.js 22, Python 3.12, Rust, 1Password CLI
# - Pre-installs pm2, express, some MCP packages
# - Final image size: ~1.5-2GB (Node + Python + Rust toolchain)
```

**Troubleshooting build failures:**

| Error | Cause | Fix |
|-------|-------|-----|
| `RUN npx: not found` | Node not installed | Dockerfile base image issue; check Node version |
| `RUN python3: not found` | Python not installed | Add `python3` to apk install line |
| `uvx: not found` | Rust not installed | Ensure `uv` is in cargo install line |
| Slow build | First time (many deps) | Subsequent builds use Docker cache |

---

## Step 3: Test Locally (Optional)

```bash
# Start mcp-unified in a local container
cd ~/AI_Workspace/Projects/HomeNet/agentgateway/mcp-servers/mcp-unified

docker-compose up -d

# Verify endpoints are responding
# Container ports: 8088-8093 (internal) + 8080 (aggregated /health)
# Host ports: 8071-8076 (exposed, test these)
for port in {8071..8076}; do
  echo "Testing port $port..."
  curl -s http://localhost:$port/health | jq .
done

# View logs
docker-compose logs -f mcp-unified

# Stop when done
docker-compose down
```

**Expected health check response:**
```json
{
  "status": "healthy",
  "uptime_seconds": 15,
  "mcp": "filesystem"
}
```

---

## Step 4: Push Image to Registry (if needed)

If using a private registry or Docker Hub:

```bash
# Tag for registry
docker tag murpheux/mcp-unified:latest [REGISTRY]/mcp-unified:latest

# Login and push
docker login [REGISTRY]
docker push [REGISTRY]/mcp-unified:latest
```

**For this setup:** Image is assumed to be available as `murpheux/mcp-unified:latest` on `softcraftscarlet`.

---

## Step 5: Verify 1Password Service Account Token

**Before applying Terraform**, ensure the token is in 1Password:

```bash
# Check if the reference resolves
op run --env-file=op.env -- printenv OP_SERVICE_ACCOUNT_TOKEN | wc -c

# Should return: 92 (or close to it - token length in chars)
# If 0 or error, the item doesn't exist or path is wrong
```

If not found, create the item:

```bash
# Generate and store token in 1Password
op item create --category password --title "op-service-account-token" --vault private \
  "password=$(pbpaste)"  # Paste your Service Account token here

# Verify stored
op read op://private/op-service-account-token/password | wc -c
```

Then update `op.env` if the path is different:

```bash
# In op.env, adjust:
export TF_VAR_op_service_account_token = "op://private/op-service-account-token/token"
```

---

## Step 6: Plan Terraform Deployment

```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway

# Validate secrets resolve
make check-secrets

# Plan the deployment
make plan

# Review output for:
# - New docker_service: mcp-unified
# - New variable: op_service_account_token
# - Updated docker_config: agentgateway.yaml (with 6 enabled MCP targets)
```

**Expected plan output changes:**
```
Plan: 1 to add, 1 to modify, 0 to destroy

Resource actions are indicated with the following symbols:
  + create

Terraform will perform the following actions:

  # docker_service.mcp_unified will be created
  + resource "docker_service" "mcp_unified" {
      + name = "mcp-unified"
      + ...
    }

  # docker_config.agentgateway["agentgateway_yaml"] will be updated in-place
  - configuration_data = "..."
  + configuration_data = "..."
```

---

## Step 7: Apply Terraform

```bash
# This is destructive and cannot be undone easily
# Double-check the plan above before proceeding

cd ~/AI_Workspace/Projects/HomeNet/agentgateway

make apply

# Expected output:
# - Swarm config updated with new agentgateway.yaml
# - agentgateway service rolls (restarts once with new config)
# - mcp-unified service starts on softcraftscarlet
```

---

## Step 8: Verify Deployment

```bash
# Check service status
make status

# Expected: Both services show "Running" after ~30s
# agentgateway (softcraftgenia):
#   1 running
# mcp-unified:
#   1 running

# View logs (last 60 lines)
make logs

# Tail agentgateway logs
docker --context=murpheux-scarlet service logs -f softcraftgenia

# Tail mcp-unified logs
docker --context=murpheux-scarlet service logs -f mcp-unified
```

---

## Step 9: Test MCP Endpoints

Once both services are running, test connectivity:

```bash
# From your workstation (requires networking to scarlet:9443)
AGENTGW_KEY=$(op read op://private/agent-gateway-api-key/password)
CERT_PATH="$HOME/.config/opencode/agentgateway-ca.pem"

# 1. Test that agentgateway sees the MCPs
curl -sk \
  -H "Authorization: Bearer $AGENTGW_KEY" \
  https://scarlet:9443/v1/models | jq '.data[] | select(.id | contains("filesystem"))'

# 2. Test individual MCP availability (from inside the Swarm)
# SSH to scarlet and run:
docker --context=murpheux-scarlet run -it --rm --network mcp-net \
  alpine sh -c 'apk add curl && curl http://mcp-unified:8080/health | jq .'
```

---

## Troubleshooting

### mcp-unified service stuck in "Starting"

```bash
# Check why it won't start
docker --context=murpheux-scarlet service ps mcp-unified --no-trunc

# Look for error like "image not found"
# If image is missing, build and push to accessible registry, update main.tf image URL
```

### agentgateway shows "config edit error" in UI

This is expected; agentgateway.yaml is a read-only Swarm config. Edit in the repo and `make apply`.

### MCP endpoints return 500 or timeout

```bash
# Check mcp-unified logs
docker --context=murpheux-scarlet service logs mcp-unified

# Look for startup errors like:
# - "npm: not found" → Node not installed in image
# - "uvx: not found" → Python + Rust not installed
# - "op: not found" → 1Password CLI not in image

# Fix: Rebuild Dockerfile, push, update main.tf image, make apply
```

### onepassword MCP returns auth error

```bash
# Verify OP_SERVICE_ACCOUNT_TOKEN is set
docker --context=murpheux-scarlet service inspect mcp-unified \
  | jq '.Spec.TaskTemplate.ContainerSpec.Env[] | select(. | contains("OP_"))'

# If not present, check:
# 1. op.env has the reference
# 2. 1Password item exists and is readable
# 3. make plan showed the env var being added
```

---

## Rollback

If something breaks, roll back to the previous state:

```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway

# Revert files
git checkout op.env main.tf agentgateway.yaml

# Reapply
make plan
make apply

# Services will roll back to previous config
```

---

## Next: Monitor and Maintain

- **Monitor:** agentgateway dashboard at `https://scarlet:9443/ui`
- **Logs:** `docker service logs -f mcp-unified` (from scarlet)
- **Health:** Each MCP exposes `/health` on its port (8088-8093); aggregated at 8080

---

## Related Files

| File | Purpose |
|------|---------|
| `Dockerfile` | Builds mcp-unified image |
| `orchestrator.js` | Manages 6 enabled MCPs (azure disabled) with pm2 |
| `mcp-bridge.js` | Stdio→HTTP bridge per MCP |
| `package.json` | Node.js dependencies |
| `docker-compose.yml` | Local testing |
| `main.tf` | Swarm service definition |
| `agentgateway.yaml` | AgentGateway config (6 enabled targets) |
| `op.env` | 1Password secret references |
| `scripts/validate-mcp-unified.sh` | Pre-flight validation |

