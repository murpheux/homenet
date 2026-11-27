# Deploy Option B: Remote HTTP MCPs (Simplified)

**Status:** historical design note. `README.md` and `BUILD_AND_DEPLOY.md` describe the deployed system; where they differ, they win.

**Stock agentgateway image, 4 MCPs only** (3 remote HTTP + 1 remote-hosted)

---

## MCP Deployment Matrix

| MCP | Type | Deployment | Port | Status |
|-----|------|-----------|------|--------|
| **GitHub** | Remote HTTP | Swarm service | 8082 | 📋 Ready |
| **Terraform** | Remote HTTP | Swarm service | 8080 | 📋 Ready |
| **Context7** | Remote HTTP | Swarm service | 8080 | 📋 Ready |
| **Microsoft Learn** | Remote-hosted | External API | HTTPS | ✅ Ready (no deployment) |
| ~~AWS Docs~~ | ~~stdio~~ | ~~Skipped~~ | ~~N/A~~ | ⏭️ Skipped (requires custom image) |

---

## Configuration Status

✅ **agentgateway.yaml** — 4 MCPs configured (AWS Docs commented out)
✅ **main.tf** — Stock image, 3 Swarm services
✅ **op.env** — Credentials mapped to 1Password (include `TF_VAR_session_key`, optional but recommended; see README)

Note: `/mcp` requires the gateway key (`Authorization: Bearer $AGENTGATEWAY_API_KEY`); no key → 401.

---

## Deployment Steps

### Step 1: Verify 1Password Secrets

```bash
op vault list --vault private | grep -E "github-pat|terraform-cloud"
```

Expected entries:
- `github-pat` → token
- `terraform-cloud-api-token` → password (or create if missing)

Create missing ones:

```bash
op item create --category password \
  --title "terraform-cloud-api-token" \
  --vault private
  # Paste your Terraform Cloud API token when prompted
```

### Step 2: Plan Deployment

```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway

op run --env-file=op.env -- terraform plan
```

Should show:
- ✅ 1 docker_service modified (agentgateway, no image change — already v1.7.0)
- ✅ 3 docker_service created (mcp-github, mcp-terraform, mcp-context7)

### Step 3: Deploy

```bash
op run --env-file=op.env -- terraform apply
```

Type `yes` when prompted.

### Step 4: Verify Services Running

```bash
# Check services
docker --context=murpheux-scarlet service ls

# Check no crash loops
docker --context=murpheux-scarlet service ps mcp-github
docker --context=murpheux-scarlet service ps mcp-terraform
docker --context=murpheux-scarlet service ps mcp-context7

# Check agentgateway logs for MCP errors
docker --context=murpheux-scarlet service logs softcraftgenia --tail 100 | grep -iE "mcp|error|version"
```

Expected output:
```
NAME              STATE     CURRENT STATE     ERROR
mcp-github.1      Running   Running 1 min
mcp-terraform.1   Running   Running 1 min
mcp-context7.1    Running   Running 1 min
```

### Step 5: Test Connectivity

From agentgateway container:

```bash
# Get task ID
TASK=$(docker --context=murpheux-scarlet service ps softcraftgenia --no-trunc | tail -1 | awk '{print $1}')

# Test DNS
docker --context=murpheux-scarlet exec $TASK nslookup mcp-github

# Test HTTP endpoints (streamable HTTP on /mcp, reached over the mcp-net overlay;
# run from any container on mcp-net)
docker --context=murpheux-scarlet exec $TASK curl -v http://mcp-github:8082/mcp
docker --context=murpheux-scarlet exec $TASK curl -v http://mcp-terraform:8080/mcp
docker --context=murpheux-scarlet exec $TASK curl -v http://mcp-context7:8080/mcp
```

---

## Summary

**Before Deploy:**
- Terraform Cloud API token in 1Password (1 credential to add/verify)
- Rest is pre-configured

**After Deploy:**
- 3 MCP services running on Swarm
- agentgateway connects to them via hostname:port
- Microsoft Learn accessible as remote endpoint
- No custom image building required

---

## Troubleshooting

### Services won't start

```bash
docker --context=murpheux-scarlet service logs mcp-github --tail 50
# Most likely: Image not found (needs to be built/pushed)
```

**Note:** You still need Docker images for the 3 MCPs. See [Building MCP Images](#building-mcp-images) below.

### MCP unreachable

```bash
# 1. Verify service running
docker --context=murpheux-scarlet service ls | grep mcp-

# 2. Check DNS from agentgateway
TASK=$(docker --context=murpheux-scarlet service ps softcraftgenia --no-trunc | tail -1 | awk '{print $1}')
docker --context=murpheux-scarlet exec $TASK nslookup mcp-github

# 3. Test connectivity
docker --context=murpheux-scarlet exec $TASK curl -v http://mcp-github:8082/
```

---

## Building MCP Images

The 3 HTTP MCPs still need Docker images. Options:

### Option A: Use Public Images (if available)

Check Docker Hub or GitHub Container Registry:
```bash
docker pull ghcr.io/github/github-mcp-server:latest
docker tag ghcr.io/github/github-mcp-server:latest murpheux/github-mcp-server:latest
docker push murpheux/github-mcp-server:latest
```

### Option B: Build from Source

Each MCP has a GitHub repo with Dockerfile or build instructions:

**GitHub MCP:**
```bash
git clone https://github.com/github/github-mcp-server
cd github-mcp-server
docker build -t murpheux/github-mcp-server:latest .
docker push murpheux/github-mcp-server:latest
```

**Terraform MCP:**
```bash
git clone https://github.com/hashicorp/terraform-mcp-server
cd terraform-mcp-server
docker build -t murpheux/terraform-mcp-server:latest .
docker push murpheux/terraform-mcp-server:latest
```

**Context7 MCP:**
```bash
git clone https://github.com/lrstanley/context7-http
cd context7-http
docker build -t ghcr.io/lrstanley/context7-http:latest .
docker push ghcr.io/lrstanley/context7-http:latest
```

---

## Rollback (if needed)

```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway
terraform destroy
```

Type `yes` when prompted. This removes all 3 MCP services and reverts agentgateway.

---

## Next Steps

1. **Build/acquire** the 3 MCP Docker images
2. **Push** to the repositories named in `main.tf` (images are digest-pinned there)
3. **Follow deployment steps** (Plan → Apply → Verify)
4. **Test** MCPs via agentgateway API

---

**Note:** AWS Docs MCP is skipped. It requires `uvx` (Python + Rust), which would need a custom agentgateway image. Can be added later if needed.
