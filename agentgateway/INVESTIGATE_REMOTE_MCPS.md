# Investigation: Remote MCP Services (Option B)

**Status:** historical investigation log. `README.md` and `BUILD_AND_DEPLOY.md` describe the deployed system; where they differ, they win.

## Goal
Run MCPs as separate Docker Swarm services that agentgateway connects to via HTTP/TCP instead of stdio.

## Key Questions

### 1. Does agentgateway v1.7.0 support remote MCPs?

**Status:** NEED TO VERIFY
- Current config uses `stdio:` blocks (subprocess communication)
- Need to check if agentgateway supports `server:` or `http:` blocks for remote MCPs
- Schema validation earlier rejected `server:` blocks, but that might have been YAML structure issue

**How to verify:**
- Check agentgateway v1.7.0 official docs
- Look for `mcp` configuration examples with remote/HTTP transport
- Schema URL: https://raw.githubusercontent.com/agentgateway/agentgateway/v1.7.0/schema/config.json

---

### 2. Which MCPs support HTTP/Server transport?

**Research needed:**
Most official MCPs support both:
- **stdio** mode (subprocess, used currently)
- **HTTP/SSE** mode (server mode, listens on port)

**Candidates for remote deployment:**

| MCP | Transport | Port | Use Case |
|---|---|---|---|
| **1Password** | stdio/HTTP? | ? | Secrets management |
| **GitHub** | stdio/HTTP? | ? | Repo operations |
| **AWS** | HTTP? | ? | Cloud operations |
| **Kubernetes** | HTTP? | ? | K8s management |
| **Terraform** | HTTP? | ? | IaC operations |
| **PostgreSQL** | HTTP? | ? | Database ops |

**How to find out:**
- Check official MCP server documentation for each
- Look for `--server`, `--http`, `-l` flags
- Check port number defaults

---

### 3. How would Docker Swarm networking work?

**Architecture:**
```
┌─────────────────────────────────────────────────────┐
│ Docker Swarm (scarlet cluster)                      │
├─────────────────────────────────────────────────────┤
│                                                     │
│  Service: agentgateway (main)                       │
│  ├─ Port 9443: LLM API                              │
│  └─ Connects to MCPs via localhost or service DNS   │
│                                                     │
│  Service: mcp-github                                │
│  ├─ Listens: localhost:3000 (or via overlay net)    │
│  └─ Transport: HTTP/SSE                             │
│                                                     │
│  Service: mcp-terraform                             │
│  ├─ Listens: localhost:3001                         │
│  └─ Transport: HTTP/SSE                             │
│                                                     │
│  Service: mcp-kubernetes                            │
│  ├─ Listens: localhost:3002                         │
│  └─ Transport: HTTP/SSE                             │
│                                                     │
└─────────────────────────────────────────────────────┘
```

**Key questions:**
- Can services on the same Swarm reach each other via `localhost`?
- Or do we use overlay networks with service DNS names?
- How do we pass connection info to agentgateway config?

---

### 4. What's the agentgateway config syntax for remote MCPs?

**Current (stdio):**
```yaml
mcp:
  targets:
    - name: onepassword
      stdio:
        cmd: op
        args: [mcp, server]
```

**Proposed (remote HTTP)?**

Possibility A:
```yaml
mcp:
  targets:
    - name: github
      server:
        url: http://localhost:3000
```

Possibility B:
```yaml
mcp:
  targets:
    - name: github
      http:
        endpoint: http://mcp-github:3000
        headers:
          Authorization: Bearer ...
```

Possibility C:
```yaml
mcp:
  targets:
    - name: github
      remote:
        address: localhost:3000
        protocol: sse
```

**How to find out:** Schema inspection or official docs

---

## Investigation Steps

### Step 1: Check agentgateway config schema
```bash
# Download and inspect the schema
curl -s https://raw.githubusercontent.com/agentgateway/agentgateway/v1.7.0/schema/config.json | jq '.properties.mcp'
```

**What to look for:**
- `targets[].server` or `targets[].http` or `targets[].remote` properties
- Allowed properties: `url`, `endpoint`, `address`, `port`, etc.
- Transport types: `sse`, `http`, `websocket`

### Step 2: Check official MCP servers for HTTP support
```bash
# Example: Check if GitHub MCP supports server mode
npx @modelcontextprotocol/server-github --help 2>&1 | grep -i "server\|http\|port\|listen"
```

**Expected output:**
- Flags like `--server`, `--http-only`, `-l <port>`, `--listen`
- Port number documentation
- Protocol details (HTTP vs SSE vs WebSocket)

### Step 3: Test MCP server locally
```bash
# Start MCP server in server mode (not stdio)
# Example for a hypothetical MCP
mcp-github --server --port 3000

# In another terminal, test connection
curl http://localhost:3000/mcp/health
# or
curl -N http://localhost:3000/mcp/sse  # Server-Sent Events
```

### Step 4: Design Docker Compose for MCP services
```yaml
services:
  mcp-github:
    image: custom/mcp-github:latest
    command: ["--server", "--port", "3000"]
    networks:
      - agentgw
    ports:
      - "3000:3000"

  mcp-terraform:
    image: custom/mcp-terraform:latest
    command: ["--server", "--port", "3001"]
    networks:
      - agentgw
    ports:
      - "3001:3001"
```

---

## Open Questions

1. **Does agentgateway v1.7.0 support HTTP remote MCPs at all?**
   - If NO: We're stuck with stdio (option A is only choice)
   - If YES: Proceed with option B

2. **Which MCPs have server/HTTP mode?**
   - GitHub MCP: ?
   - AWS: ?
   - Terraform: ?
   - 1Password: ?

3. **What's the connection protocol?**
   - HTTP with SSE (Server-Sent Events)?
   - WebSocket?
   - Custom MCP over HTTP?

4. **Can services reach each other via localhost in Swarm?**
   - Or do we need overlay networks and service DNS?

5. **How do we build custom MCP server images with HTTP support?**
   - Some MCPs might not ship with HTTP transport
   - Might need wrapper/adapter

---

## Next Steps

1. **Research:** Check agentgateway v1.7.0 schema + official docs
2. **Prototype:** Try running one MCP as separate service
3. **Test:** Verify agentgateway can connect to it
4. **Scale:** Add more MCPs as services
5. **Deploy:** Update terraform for Swarm deployment

---

## Success Criteria

✅ Agentgateway v1.7.0 supports remote/HTTP MCPs  
✅ At least one MCP server can run with HTTP transport  
✅ Docker Swarm services can communicate  
✅ agentgateway.yaml has valid config to connect to remote MCPs  
✅ MCP is accessible from agentgateway service  
✅ No HTTP 500 errors  

---

## If Option B doesn't work...

Fallback: **Option A - Custom Image**
- Build image with all MCP dependencies baked in
- Run MCPs in stdio mode within same container
- Simpler but less flexible

