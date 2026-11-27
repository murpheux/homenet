# Option B Implementation: Remote HTTP MCP Services

**Status:** historical design note. `README.md` and `BUILD_AND_DEPLOY.md` describe the deployed system; where they differ, they win.

**Status:** ✅ CONFIGURATION COMPLETE — Images prebuilt and pinned (see `BUILD_AND_DEPLOY.md`)

---

## Overview

agentgateway v1.7.0 supports remote MCPs via **streamable HTTP transport**. Rather than running MCPs as subprocesses (stdio) in the agentgateway container—which fails due to missing binaries in the minimal Chainguard image—we deploy each MCP as a **separate Docker Swarm service**.

This architecture:
- ✅ Avoids bloating agentgateway's container image
- ✅ Isolates MCP failures from the gateway
- ✅ Scales MCPs independently
- ✅ Uses Swarm's overlay network for service-to-service communication
- ✅ Credentials are resolved from 1Password at apply time and passed as container env vars; only TLS material and the UI htpasswd are Swarm secrets

---

## MCP Deployment Matrix

### HTTP-Based Services (Remote, Swarm-deployed)

| MCP | Protocol | Port | Image | Command | Credentials |
|-----|----------|------|-------|---------|-------------|
| **GitHub** | Streamable HTTP | 8082 | `murpheux/github-mcp-server` (digest-pinned in `main.tf`) | `github-mcp-server http` | `GITHUB_PAT` |
| **Terraform** | Streamable HTTP | 8080 | `murpheux/terraform-mcp-server` (digest-pinned in `main.tf`) | `terraform-mcp-server streamable-http --transport-port 8080` | `TERRAFORM_CLOUD_TOKEN` |
| **Context7** | Streamable HTTP | 8080 | `ghcr.io/lrstanley/context7-http:latest` | `/app/context7-http --bind-addr 0.0.0.0:8080` | None |

### Hosted MCPs (External, no local service)

| MCP | Type | Endpoint | Credentials |
|-----|------|----------|-------------|
| **Microsoft Learn** | Remote-hosted | `https://learn.microsoft.com/api/mcp` | None (public) |

### Stdio-based MCPs (In-process, requires custom image)

| MCP | Protocol | Limitation | Status |
|-----|----------|-----------|--------|
| **AWS Docs** | stdio | Requires `uvx` (Python + uv) | ⚠️ Commented out in YAML |

---

## agentgateway.yaml Configuration

```yaml
mcp:
  gateways:
    - default
  targets:
    # Remote HTTP MCPs (run as separate Swarm services)
    - name: github
      mcp:
        host: http://mcp-github:8082/mcp    # Service DNS name on the mcp-net overlay

    - name: terraform
      mcp:
        host: http://mcp-terraform:8080/mcp

    - name: context7
      mcp:
        host: http://mcp-context7:8080/mcp

    # Microsoft Learn - Already hosted by Microsoft
    - name: mslearn
      sse:
        host: learn.microsoft.com
        path: /api/mcp

    # AWS Docs - stdio only (disabled until custom image)
    # - name: awsdocs
    #   stdio:
    #     cmd: uvx
    #     args: [awslabs.aws-documentation-mcp-server@latest]
```

**How it works:**
- Swarm's internal DNS resolves `mcp-github` → service VIP → task IP
- agentgateway connects to `http://mcp-github:8082/mcp` for the GitHub MCP
- Each service handles its own process lifecycle, restarts, and logging

---

## Terraform Deployment (`main.tf`)

### Variables Added

```hcl
variable "terraform_cloud_token" {
  description = "Terraform Cloud API token for Terraform MCP"
  type        = string
  sensitive   = true
  default     = ""
}
```

### Services Added

Three new `docker_service` resources:
- `docker_service.mcp_github`
- `docker_service.mcp_terraform`
- `docker_service.mcp_context7`

Each service:
- Runs on `softcraftscarlet` (CPU constraints: x86-64-v3+)
- Listens on its designated port (8082, 8080, 8080)
- Publishes no ports; joins the shared `mcp-net` overlay (`docker_network.mcp_net`) for service DNS/VIP
- Has restart policy: `condition = "any"`, `delay = "10s"`, `window = "60s"`
- Depends on `docker_service.agentgateway` to avoid race conditions

---

## 1Password Integration (`op.env`)

```bash
export TF_VAR_github_pat                 = "op://private/github-pat/token"
export TF_VAR_terraform_cloud_token      = "op://private/terraform-cloud-api-token/password"
export TF_VAR_session_key               = "op://private/agentgateway-session-key/password"   # optional, 64 hex
```

`/mcp` requires the gateway key (`Authorization: Bearer $AGENTGATEWAY_API_KEY`); no key → 401.

**Apply with:**
```bash
op run --env-file=op.env -- terraform apply
```

---

## Docker Swarm Overlay Network

**Services communicate via Swarm's internal overlay network:**

```
┌─────────────────────────────────────────────┐
│ Swarm Overlay Network (127.17.0.0/16)       │
├─────────────────────────────────────────────┤
│                                             │
│  Service: agentgateway (VIP: 127.17.0.3)    │
│  ├─ Port 9443: LLM API (external ingress)   │
│  └─ Port 8080: HTTP redirect                │
│                                             │
│  Service: mcp-github (VIP: 127.17.0.4)      │
│  └─ Port 8082: /mcp (internal only)     │
│                                             │
│  Service: mcp-terraform (VIP: 127.17.0.5)   │
│  └─ Port 8080: /mcp (internal only)     │
│                                             │
│  Service: mcp-context7 (VIP: 127.17.0.6)    │
│  └─ Port 8080: /mcp (internal only)     │
│                                             │
│  External: Microsoft Learn API              │
│  └─ Reached via internet (no firewall block)│
│                                             │
└─────────────────────────────────────────────┘
```

**DNS Resolution:**
```bash
# From agentgateway task, the Swarm embedded DNS (127.0.0.11:53) resolves:
nslookup mcp-github     # → 127.17.0.4
nslookup mcp-terraform  # → 127.17.0.5
nslookup mcp-context7   # → 127.17.0.6
```

---

## Next Steps

### Phase 1: Build Docker Images

Each MCP needs a Docker image with the HTTP server binary and dependencies:

**GitHub MCP:**
```dockerfile
FROM golang:1.26-alpine AS builder
RUN git clone https://github.com/github/github-mcp-server /src
WORKDIR /src
RUN go build -o github-mcp-server .

FROM alpine:latest
COPY --from=builder /src/github-mcp-server /usr/local/bin/
ENTRYPOINT ["github-mcp-server"]
```

**Terraform MCP:**
```dockerfile
FROM hashicorp/terraform:latest
# terraform-mcp-server comes pre-built in Terraform images
# or build from: https://github.com/hashicorp/terraform-mcp-server
```

**Context7 MCP:**
```dockerfile
FROM golang:1.26-alpine AS builder
RUN git clone https://github.com/lrstanley/context7-http /src
WORKDIR /src
RUN go build -o context7-http .

FROM alpine:latest
COPY --from=builder /src/context7-http /usr/local/bin/
ENTRYPOINT ["context7-http"]
```

Images should be:
- Pushed to `cr.agentgateway.dev/` registry (or your image registry)
- Tagged as `:latest` or use semantic versioning
- As small as possible (alpine base + binary)

### Phase 2: Deploy

```bash
# 1. Ensure all 1Password secrets exist:
op item create --category password \
  --title terraform-cloud-api-token \
  --vault private \
  --generate-password

# 2. Apply Terraform (triggers Swarm service deployment)
op run --env-file=op.env -- terraform apply

# 3. Verify services are running
docker --context=murpheux-scarlet service ls
docker --context=murpheux-scarlet service logs mcp-github
docker --context=murpheux-scarlet service logs mcp-terraform
docker --context=murpheux-scarlet service logs mcp-context7

# 4. Test connectivity from agentgateway
docker --context=murpheux-scarlet exec -it softcraftgenia_<taskid> \
  curl -v http://mcp-github:8082/mcp

# 5. Test MCP availability from agentgateway logs
docker --context=murpheux-scarlet service logs softcraftgenia | grep -i "mcp\|error"
```

### Phase 3: Validation

- ✅ All 3 services running (`docker service ls`)
- ✅ No crash loops (check `docker service ps <name>`)
- ✅ No 500 errors in agentgateway logs
- ✅ MCP tools show up in agentgateway tooling
- ✅ Each MCP responds to `initialize` handshake

---

## Fallback: AWS Docs MCP (Stdio-only)

AWS Docs MCP requires `uvx` (Python + Rust toolchain), which the minimal Chainguard image lacks.

**Options:**
1. **Build custom agentgateway image** with Python + uv, then enable stdio MCP
2. **Skip AWS Docs** (least critical of the 5)
3. **Use alternative** AWS documentation tools

If you want to include it:

```dockerfile
# Custom agentgateway image
FROM cr.agentgateway.dev/agentgateway:v1.7.0
RUN apk add --no-cache python3 pip
RUN pip install uv
```

Then uncomment in `agentgateway.yaml`:
```yaml
- name: awsdocs
  stdio:
    cmd: uvx
    args: [awslabs.aws-documentation-mcp-server@latest]
```

---

## Troubleshooting

### Service won't start

```bash
# Check logs
docker --context=murpheux-scarlet service logs mcp-github

# Check if it reached desired replicas
docker --context=murpheux-scarlet service ps mcp-github
```

### MCP unreachable from agentgateway

```bash
# Test DNS resolution
docker --context=murpheux-scarlet exec softcraftgenia \
  nslookup mcp-github

# Test HTTP connectivity
docker --context=murpheux-scarlet exec softcraftgenia \
  curl -v http://mcp-github:8082/mcp
```

### agentgateway MCP errors

```bash
# Full service logs
docker --context=murpheux-scarlet service logs softcraftgenia --tail 500 | grep -i "mcp\|error\|warn"

# Look for "Version negotiation failed" or "Connect refused"
```

---

## Summary

✅ **Configuration Complete:**
- `agentgateway.yaml` updated with remote MCP syntax
- `main.tf` Terraform code for 3 Swarm services
- `op.env` credentials mapped to 1Password
- Architecture documented with Docker Swarm overlay networking

⏳ **Remaining Work:**
1. Build/push Docker images for 3 MCPs
2. Run `op run --env-file=op.env -- terraform apply`
3. Verify services and connectivity
4. Test MCP functionality end-to-end

---

**Reference:** [agentgateway MCP Configuration](https://github.com/agentgateway/agentgateway/blob/v1.7.0/docs/mcp.md)
