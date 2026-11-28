# mcp-unified: Complete Implementation Summary

**Date:** 2026-11-27  
**Status:** ✅ Ready for Build & Deployment  
**Approach:** Path A — HTTP-based remote MCPs (single unified container)

---

## What Was Built

A **single Docker container** (`mcp-unified`) that runs all 7 new MCPs as stdio subprocesses with pm2 lifecycle management, exposing each on a different HTTP port:
- **Internal (container/Swarm):** 8081-8087
- **External (local testing):** 8071-8077 (host ports, mapped to container 8081-8087)

### Architecture

```
┌─────────────────────────────────────────────┐
│ Docker Swarm (mcp-net overlay)              │
├─────────────────────────────────────────────┤
│                                             │
│  mcp-unified container (pm2 orchestrator)   │
│  Internal ports (8081-8087):                │
│  ├─ 8081: filesystem                        │
│  ├─ 8082: drawio                            │
│  ├─ 8083: awsdocs                           │
│  ├─ 8084: onepassword (op CLI)              │
│  ├─ 8085: docker                            │
│  ├─ 8086: gcp                               │
│  └─ 8087: azure                             │
│  Local testing ports (8071-8077):           │
│  └─ Maps to container 8081-8087             │
│       ↑                                      │
│       └─ orchestrator.js (pm2)              │
│       └─ mcp-bridge.js (stdio→HTTP)         │
│                                             │
│  agentgateway ──HTTP──→ mcp-unified:808X    │
│       ↑                                      │
│       ├─ Clients connect via port 9443      │
│       └─ Requests → 7 MCPs                  │
│                                             │
└─────────────────────────────────────────────┘
```

### Key Design Decisions

| Decision | Rationale |
|----------|-----------|
| **Single container** | Simpler to manage than 7 separate services |
| **pm2 lifecycle** | Handles process restarts, cleanup, logging |
| **Internal ports only** | No Swarm ingress exposure; agentgateway connects via mcp-net overlay |
| **stdio MCPs** | Most MCPs only support stdio; HTTP bridge handles transport |
| **1Password Service Account** | Standard method for unattended op CLI access |

---

## 📦 Deliverables

### 1. Docker Container (mcp-servers/mcp-unified/)

**Dockerfile**
- Alpine Node.js 22 base (lightweight, secure)
- Pre-installs Python 3.12 (for uvx)
- Pre-installs Rust + Cargo (for uvx)
- Pre-installs 1Password CLI (`op`)
- Pre-installs pm2 globally
- Pre-installs some MCP packages (filesystem, drawio)
- Runtime MCPs installed on first start (awsdocs, docker, gcp, azure via npx/uvx)
- Exposes ports 8081-8087
- Health checks on port 8081/health

**orchestrator.js** (270 lines)
- Main entry point (runs with `node orchestrator.js`)
- Defines 7 MCPs with their stdio commands
- Uses pm2 programmatic API to start/manage processes
- Creates HTTP servers for each MCP (via mcp-bridge.js)
- Graceful shutdown (SIGTERM/SIGINT handlers)
- Startup banner showing all MCPs and their URLs
- Debug logging: `DEBUG=mcp-unified:* node orchestrator.js`

**mcp-bridge.js** (182 lines)
- Reusable HTTP↔stdio bridge class
- Handles MCP protocol over HTTP using Server-Sent Events (SSE)
- POST /mcp for client requests → stdio subprocess
- GET /health for agentgateway health checks
- Graceful client disconnect handling
- Error logging and timeout management

**package.json**
- Runtime dependencies: express, pm2, debug, etc.
- Node.js ≥22.0.0 required
- Scripts for development (npm start, npm run dev, npm run logs)

**docker-compose.yml**
- Local testing setup (run mcp-unified on localhost:8081-8087)
- Health checks configured
- Environment variables for OP_SERVICE_ACCOUNT_TOKEN (optional)

### 2. Terraform Configuration (main.tf)

**New Variable**
```hcl
variable "op_service_account_token" {
  description = "1Password Service Account token for mcp-unified"
  type        = string
  sensitive   = true
  default     = ""
}
```

**New Service**
```hcl
resource "docker_service" "mcp_unified" {
  name = "mcp-unified"
  # Runs on mcp-net overlay
  # Environment: TZ, NODE_ENV, DEBUG
  # Conditionally injects OP_SERVICE_ACCOUNT_TOKEN
  # Replicates 1, placed on softcraftscarlet
  # Restart policy: any (delay 10s, window 1m)
}
```

### 3. Configuration Files

**op.env** (updated)
```bash
export TF_VAR_op_service_account_token = "op://private/op-service-account-token/token"
```
- Reference only (no actual secret value)
- Resolved by `op run --env-file=op.env` before Terraform

**agentgateway.yaml** (updated)
```yaml
mcp:
  targets:
    # ... existing 4 MCPs (github, terraform, context7, mslearn)
    
    # New 7 MCPs from mcp-unified
    - name: filesystem
      mcp:
        host: http://mcp-unified:8081/mcp
    - name: drawio
      mcp:
        host: http://mcp-unified:8082/mcp
    - name: awsdocs
      mcp:
        host: http://mcp-unified:8083/mcp
    - name: onepassword
      mcp:
        host: http://mcp-unified:8084/mcp
    - name: docker
      mcp:
        host: http://mcp-unified:8085/mcp
    - name: gcp
      mcp:
        host: http://mcp-unified:8086/mcp
    - name: azure
      mcp:
        host: http://mcp-unified:8087/mcp
```

### 4. Documentation

**BUILD_MCP_UNIFIED.md**
- Step-by-step build & deploy guide
- 9 detailed steps from prerequisites through verification
- Troubleshooting table for common issues
- Local testing instructions
- Registry/push instructions

**DEPLOY_MCP_UNIFIED.md**
- Pre-deployment checklist
- 4-step deployment process
- Critical do's and don'ts
- Rollback instructions
- Post-deployment verification
- Troubleshooting guide

**scripts/validate-mcp-unified.sh**
- Pre-flight validation script
- Checks: Docker files exist, Terraform config in place, agentgateway.yaml has targets, op.env has token reference
- YAML syntax validation
- Summary and next steps

---

## 🚀 Deployment Checklist

### Before You Begin
- [ ] 1Password Service Account token created & stored in `op://private/op-service-account-token/token`
- [ ] Terraform Cloud workspace authenticated (`terraform login`)
- [ ] 1Password CLI signed in (`op auth login`)
- [ ] Docker installed (`docker --version`)

### Build Phase
- [ ] Run validation: `bash scripts/validate-mcp-unified.sh`
- [ ] Build Docker image: `docker build -t murpheux/mcp-unified:latest mcp-servers/mcp-unified/`
- [ ] Test locally (optional): `docker-compose -f mcp-servers/mcp-unified/docker-compose.yml up`
- [ ] Verify all 7 endpoints respond to health checks

### Deploy Phase
- [ ] Review Terraform plan: `op run --env-file=op.env -- terraform plan`
- [ ] Check for expected changes (mcp-unified service + agentgateway.yaml config)
- [ ] Apply: `op run --env-file=op.env -- terraform apply -auto-approve`
- [ ] Wait 30-60s for services to stabilize

### Verify Phase
- [ ] Check status: `docker --context=murpheux-scarlet service ps mcp-unified`
- [ ] View logs: `docker --context=murpheux-scarlet service logs mcp-unified`
- [ ] Test MCP endpoints: `curl http://mcp-unified:808X/health` (from Swarm)
- [ ] Verify agentgateway sees MCPs: `curl https://scarlet:9443/v1/models` (from workstation)

---

## 📊 MCP Details

| MCP | Port | Command | Transport | Status |
|-----|------|---------|-----------|--------|
| **filesystem** | 8081 (8071 test) | `npx @modelcontextprotocol/server-filesystem /Users/murpheux/projects` | stdio → HTTP | ✅ Ready |
| **drawio** | 8082 (8072 test) | `npx @drawio/mcp` | stdio → HTTP | ✅ Ready |
| **awsdocs** | 8083 (8073 test) | `uvx awslabs.aws-documentation-mcp-server@latest` | stdio → HTTP | ✅ Ready |
| **onepassword** | 8084 (8074 test) | `op mcp server` | stdio → HTTP + `OP_SERVICE_ACCOUNT_TOKEN` | ✅ Ready |
| **docker** | 8085 (8075 test) | `uvx mcp-server-docker@latest` | stdio → HTTP | ✅ Ready |
| **gcp** | 8086 (8076 test) | `npx -y gcp-mcp` | stdio → HTTP | ✅ Ready |
| **azure** | 8087 (8077 test) | `npx -y @azure-devops/mcp@latest` | stdio → HTTP | ✅ Ready |

---

## ⚠️ Critical Notes

### Security
- ✅ No plaintext secrets in code/configs
- ✅ 1Password Service Account token injected via `OP_SERVICE_ACCOUNT_TOKEN` env var
- ✅ Gateway API keys remain in keyHash format
- ✅ MCP ports (8081-8087) are internal-only (mcp-net overlay)

### Breaking Changes
- ❌ **None.** Existing MCPs (github, terraform, context7, mslearn) are untouched
- ✅ agentgateway.yaml updated with new targets; old targets remain functional

### Assumptions
- ✅ Docker image pushed to `murpheux/mcp-unified:latest` (accessible from scarlet)
- ✅ 1Password Service Account token available at `op://private/op-service-account-token/token`
- ✅ Swarm cluster has `softcraftscarlet` with mcp-net overlay reachable

---

## 🔄 What to Do Next

### Immediate (Before Deployment)
```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway

# 1. Validate everything is in place
bash scripts/validate-mcp-unified.sh

# 2. Build the Docker image
docker build -t murpheux/mcp-unified:latest mcp-servers/mcp-unified/

# 3. Review the deployment plan
make check-secrets
make plan
```

### Deployment
```bash
# 4. Apply the Terraform changes
make apply

# 5. Wait for services to stabilize (30-60s)
make status

# 6. Verify MCPs are healthy
docker --context=murpheux-scarlet service logs -f mcp-unified
```

### After Deployment
```bash
# 7. Test endpoints
AGENTGW_KEY=$(op read op://private/agent-gateway-api-key/password)
curl -sk -H "Authorization: Bearer $AGENTGW_KEY" https://scarlet:9443/v1/models | jq '.data | length'

# 8. Monitor for 5-10 minutes
docker --context=murpheux-scarlet service logs mcp-unified
```

---

## 📚 Reference Files

| File | Location | Purpose |
|------|----------|---------|
| Dockerfile | `mcp-servers/mcp-unified/Dockerfile` | Container image definition |
| orchestrator.js | `mcp-servers/mcp-unified/orchestrator.js` | pm2 MCP lifecycle manager |
| mcp-bridge.js | `mcp-servers/mcp-unified/mcp-bridge.js` | Stdio↔HTTP bridge utility |
| package.json | `mcp-servers/mcp-unified/package.json` | Node.js dependencies |
| docker-compose.yml | `mcp-servers/mcp-unified/docker-compose.yml` | Local testing |
| main.tf | `main.tf` | Terraform service config |
| op.env | `op.env` | 1Password secret references |
| agentgateway.yaml | `agentgateway.yaml` | AgentGateway config (7 new targets) |
| BUILD_MCP_UNIFIED.md | `BUILD_MCP_UNIFIED.md` | Build & deploy guide |
| DEPLOY_MCP_UNIFIED.md | `DEPLOY_MCP_UNIFIED.md` | Deployment checklist |
| scripts/validate-mcp-unified.sh | `scripts/validate-mcp-unified.sh` | Pre-flight validation |

---

## ✅ Verification Checklist

Before considering this complete:

- [ ] All Docker files exist and are valid (Dockerfile, orchestrator.js, mcp-bridge.js, package.json)
- [ ] Terraform variable `op_service_account_token` is defined in main.tf
- [ ] Terraform service `mcp_unified` is defined in main.tf
- [ ] agentgateway.yaml has 7 new MCP targets (filesystem through azure)
- [ ] op.env has `TF_VAR_op_service_account_token` reference
- [ ] Validation script exists and is executable
- [ ] BUILD_MCP_UNIFIED.md provides step-by-step instructions
- [ ] DEPLOY_MCP_UNIFIED.md provides deployment checklist
- [ ] No existing MCPs have been modified

---

## 🎯 Success Criteria

Deployment is successful when:

1. ✅ `mcp-unified` service shows `Running` in `docker service ps`
2. ✅ All 7 MCPs report `healthy` on their `/health` endpoints
3. ✅ agentgateway logs show `mcp_unified_target_initialized` messages
4. ✅ Agents can call tools from filesystem, drawio, awsdocs, onepassword, docker, gcp, and azure MCPs
5. ✅ Existing MCPs (github, terraform, context7, mslearn) continue to work

---

**🚀 You're ready to build and deploy!**

Start with:
```bash
cd ~/AI_Workspace/Projects/HomeNet/agentgateway && bash scripts/validate-mcp-unified.sh
```

Questions or issues? See BUILD_MCP_UNIFIED.md or DEPLOY_MCP_UNIFIED.md.
