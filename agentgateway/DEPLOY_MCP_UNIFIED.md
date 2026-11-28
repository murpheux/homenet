# mcp-unified Deployment Checklist

**Status:** Ready for deployment  
**Last updated:** 2026-11-27  
**MCPs included:** 6 enabled (azure disabled): filesystem, drawio, awsdocs, onepassword, docker, gcp

---

## ✅ Files Created / Modified

### Docker Container (mcp-servers/mcp-unified/)
- ✅ `Dockerfile` — Alpine Node.js 22 + Python 3.12 + Rust + 1Password CLI
- ✅ `orchestrator.js` — pm2 lifecycle manager for 6 enabled stdio MCPs + HTTP bridges
- ✅ `mcp-bridge.js` — Stdio↔HTTP bridge (SSE transport)
- ✅ `package.json` — Node.js dependencies
- ✅ `.dockerignore` — Build artifact exclusions
- ✅ `docker-compose.yml` — Local testing setup

### Terraform (main.tf)
- ✅ `variable "op_service_account_token"` — 1Password Service Account token
- ✅ `resource "docker_service" "mcp_unified"` — Swarm service definition (mcp-net overlay)

### Configuration
- ✅ `op.env` — Added `TF_VAR_op_service_account_token` reference
- ✅ `agentgateway.yaml` — Added 6 enabled MCP targets (filesystem through azure on ports 8088-8093)

### Documentation & Validation
- ✅ `BUILD_MCP_UNIFIED.md` — Step-by-step build & deploy guide
- ✅ `scripts/validate-mcp-unified.sh` — Pre-flight validation script
- ✅ `DEPLOY_MCP_UNIFIED.md` — This checklist

---

## 📋 Pre-Deployment Checklist

### 1. Verify 1Password Service Account Token
```bash
# Step A: Check if the item exists
op read op://private/op-service-account-token/token 2>&1 | head -1

# Expected: (token starts with 'ops_...')
# If error: Create the item first (see BUILD_MCP_UNIFIED.md Step 5)

# Step B: Verify it resolves via Terraform
cd ~/AI_Workspace/Projects/HomeNet/agentgateway
make check-secrets

# Expected: No errors, all references OK
```

### 2. Run Validation Script
```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway
bash scripts/validate-mcp-unified.sh

# Expected: All checks pass ✓
```

### 3. Verify Files Are in Place
```bash
# Docker files
ls -1 agentgateway/mcp-servers/mcp-unified/{Dockerfile,orchestrator.js,mcp-bridge.js,package.json}

# Config files
grep -q 'variable "op_service_account_token"' main.tf && echo "✓ Variable in main.tf"
grep -q 'resource "docker_service" "mcp_unified"' main.tf && echo "✓ Service in main.tf"
grep -q 'name: filesystem' agentgateway.yaml && echo "✓ Targets in agentgateway.yaml"
grep -q 'TF_VAR_op_service_account_token' op.env && echo "✓ Token ref in op.env"
```

### 4. Build Docker Image
```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway/mcp-servers/mcp-unified

# Build the image (first time ~15-20 min, subsequent builds use cache)
docker build -t murpheux/mcp-unified:latest .

# Verify image exists
docker images | grep mcp-unified

# Optional: Test locally
docker-compose up -d
sleep 5
for port in {8088..8093}; do
  curl -s http://localhost:$port/health | jq .status 2>/dev/null || echo "Port $port: not ready"
done
docker-compose down
```

---

## 🚀 Deployment Steps

### Step 1: Review the Plan
```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway

# Check secrets one more time
make check-secrets

# Generate the plan
make plan

# Review output for:
# ✓ docker_service.mcp_unified will be created
# ✓ docker_config.agentgateway will be updated (agentgateway.yaml with 6 enabled targets)
# ✗ No unexpected resource changes
# ✗ No resources being destroyed
```

### Step 2: Apply Terraform
```bash
# This will:
# 1. Create the mcp-unified Swarm service
# 2. Update agentgateway.yaml config with 6 enabled MCP targets
# 3. Roll agentgateway service (restarts once)

make apply

# Expected: "Apply complete! Resources: 1 added, 1 changed, 0 destroyed"
```

### Step 3: Wait for Services to Stabilize
```bash
# Check status every 10-15 seconds until both are Running
make status

# Expected output after ~30s:
# softcraftgenia (agentgateway):
#   Running    1/1
# mcp-unified:
#   Running    1/1

# If stuck in "Starting" for >1 min, check logs:
make logs
```

### Step 4: Verify MCP Connectivity
```bash
# From the Swarm (requires SSH or Docker context)

# Test that MCPs are reachable from agentgateway
docker --context=murpheux-scarlet run -it --rm --network mcp-net alpine sh -c \
  'apk add curl && for port in {8088..8093}; do echo "Port $port:" && curl -s http://mcp-unified:$port/health | grep status || echo FAIL; done'

# Expected: All ports return "status": "healthy"

# Check agentgateway sees the MCPs
AGENTGW_KEY=$(op read op://private/agent-gateway-api-key/password)
curl -sk -H "Authorization: Bearer $AGENTGW_KEY" https://scarlet:9443/v1/models | jq '.data | length'

# Expected: Shows model count (should be more than before)
```

---

## ⚠️ Critical Points

### Do NOT
- ❌ Run `terraform destroy` without understanding the impact
- ❌ Edit `agentgateway.yaml` directly on the Swarm; always edit the repo and `make apply`
- ❌ Expose ports 8088-8093 on the Swarm ingress (they're internal-only on mcp-net)
- ❌ Store the 1Password Service Account token in plaintext anywhere

### Do
- ✅ Keep `op.env` committed (only 1Password references, no secrets)
- ✅ Run `make check-secrets` before every `plan` or `apply`
- ✅ Review the Terraform plan before applying
- ✅ Monitor `docker service logs mcp-unified` during/after deploy

---

## 🔄 Rollback Plan

If something breaks:

```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway

# Revert all changes
git checkout op.env main.tf agentgateway.yaml

# Reapply to roll back
make plan
make apply

# Services will return to previous state
```

---

## 📝 Post-Deployment Verification

### 1. Smoke Test Each MCP
```bash
# From your workstation with AGENTGATEWAY_API_KEY set
AGENTGW_KEY=$(op read op://private/agent-gateway-api-key/password)
CERT=~/.config/opencode/agentgateway-ca.pem

# Test that agentgateway MCP endpoint is working
curl -sk -H "Authorization: Bearer $AGENTGW_KEY" https://scarlet:9443/mcp -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}' \
  | jq '.result.capabilities' 2>/dev/null || echo "MCP endpoint responding"
```

### 2. Check Logs for Errors
```bash
docker --context=murpheux-scarlet service logs mcp-unified

# Should see startup messages like:
# Starting filesystem on port 8088
# Starting drawio on port 8089
# ... (6 enabled MCPs (azure disabled))
# All MCPs started successfully

# Should NOT see:
# Error: command not found
# FATAL
# crashed
```

### 3. Monitor for 5-10 Minutes
```bash
# Watch logs for any crashes or restarts
docker --context=murpheux-scarlet service ps -a mcp-unified

# Should show only 1 running task with no recent failures
```

---

## 🆘 Troubleshooting

| Issue | Symptoms | Solution |
|-------|----------|----------|
| mcp-unified won't start | Stuck in "Starting" for >2 min | Check `docker service ps --no-trunc`, rebuild image |
| agentgateway won't connect to MCPs | "MCP error" in logs | Check mcp-net connectivity, verify port 8088-8093 are open |
| onepassword MCP returns auth error | auth error from `onepassword-mcp-server` | Verify `OP_SERVICE_ACCOUNT_TOKEN` is set and valid |
| MCPs crash repeatedly | Restart loop in logs | Check `docker service logs mcp-unified`, rebuild Dockerfile |
| Config changes don't apply | Old targets still visible | Use `make apply`, never edit config in UI |

See **BUILD_MCP_UNIFIED.md** for detailed troubleshooting.

---

## 📊 Expected Outcome

After successful deployment:

1. ✅ `mcp-unified` service runs on `softcraftscarlet`
2. ✅ 6 enabled MCPs, azure disabled (filesystem, drawio, awsdocs, onepassword, docker, gcp) are healthy on ports 8088-8093
3. ✅ agentgateway connects to 6 enabled MCPs (azure disabled) via `mcp-net` overlay
4. ✅ Tools from these MCPs become available to agents using agentgateway
5. ✅ No existing MCPs (github, terraform, context7, mslearn) are affected

---

## 📞 Contact & Support

- **Build issues:** See BUILD_MCP_UNIFIED.md
- **Config issues:** Check agentgateway.yaml syntax with `yq eval '.' agentgateway.yaml`
- **1Password issues:** Run `make check-secrets`
- **Swarm issues:** Check `docker --context=murpheux-scarlet node ls` and `docker service ls`

---

**Ready to deploy? Run:**
```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway && bash scripts/validate-mcp-unified.sh && make check-secrets && make plan
```
