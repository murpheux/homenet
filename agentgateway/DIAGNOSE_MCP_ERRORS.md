# Diagnosing MCP HTTP 500 Errors

The error `Version negotiation failed: the server answered the probe with HTTP 500` means agentgateway tried to connect to an MCP server and got an error during the initial protocol handshake.

## Step 1: Check Service Logs

**On your host, run:**

```bash
docker --context=murpheux-scarlet service logs softcraftgenia --tail 200 2>&1 | grep -i "mcp\|error\|warn"
```

**Look for patterns like:**
- `retrying MCP connect` - MCP is failing to start
- `server=gateway` with error details
- Specific error messages about which MCP

**Share this output - it will tell us exactly which MCP is failing.**

---

## Step 2: Check Which Binaries Are In Container

The most common cause is that required binaries are **not installed** in the agentgateway image:

```bash
# Check if each command exists in the container
docker --context=murpheux-scarlet exec softcraftgenia which op
docker --context=murpheux-scarlet exec softcraftgenia which npx
docker --context=murpheux-scarlet exec softcraftgenia which uvx
docker --context=murpheux-scarlet exec softcraftgenia which docker
docker --context=murpheux-scarlet exec softcraftgenia which node
```

**Expected results:**
- `op` → ✅ should exist (pre-installed)
- `npx` → ❌ probably missing (requires Node.js/npm)
- `uvx` → ❌ probably missing (requires Rust toolchain)
- `docker` → ❌ probably missing (requires Docker socket + client)
- `node` → ❌ probably missing (requires Node.js)

---

## Step 3: Test Individual MCPs

**Run from your host:**

```bash
# Test onepassword (most likely to work)
docker --context=murpheux-scarlet exec softcraftgenia \
  op mcp server <<<'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}'

# Test github (will fail if npx missing)
docker --context=murpheux-scarlet exec softcraftgenia \
  timeout 5 npx -y @modelcontextprotocol/server-github <<<'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}'

# Test agent-instructions
docker --context=murpheux-scarlet exec softcraftgenia \
  timeout 2 node /config/mcp-servers/agent-instructions/index.js <<<'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}'
```

**What to look for:**
- If you see `{"jsonrpc":"2.0"...` in the response → ✅ MCP is working
- If you see `command not found` → ❌ Binary is missing
- If you see nothing or error → ❌ MCP failed

---

## Step 4: Identify the Root Cause

Based on results from Step 2 & 3, the issue is likely one of:

### A. Missing binaries (most common)

**Problem:** `npx`, `uvx`, `node`, or `docker` not in container

**Solution options:**
1. **Disable broken MCPs** in `agentgateway.yaml` (temporary)
2. **Build custom image** with required tools (better)
3. **Use only working MCPs** (pragmatic)

### B. Protocol error

**Problem:** MCP responds but doesn't follow the protocol

**Signs:** 
- MCP returns JSON but agentgateway still fails
- Error mentions protocol version mismatch

**Solution:** Check MCP server logs for detailed error

### C. Environment variables missing

**Problem:** MCP needs credentials but they're not set

**Signs:**
- Error about missing `GITHUB_PAT` or similar

**Solution:** Verify `op.env` and 1Password secrets

### D. Package installation needed

**Problem:** MCP package not installed (e.g., `@modelcontextprotocol/server-github`)

**Signs:**
- `npx` says package not found
- Error about missing module

**Solution:** Pre-install in custom Docker image

---

## Solution Options

### Option 1: Disable Problem MCPs (Quick Fix)

Edit `agentgateway.yaml` and comment out failing MCPs:

```yaml
mcp:
  gateways:
    - default
  targets:
    # Temporarily disabled - missing dependencies
    # - name: github
    #   stdio:
    #     cmd: npx
    #     args: ...
    
    # Working MCPs only:
    - name: onepassword
      stdio:
        cmd: op
        args:
          - mcp
          - server
```

Then: `make plan && make apply`

### Option 2: Build Custom Image (Better)

Create `Dockerfile.agentgateway`:

```dockerfile
FROM cr.agentgateway.dev/agentgateway:v1.7.0

# Install Node.js + npm for GitHub MCP
RUN apk add --no-cache nodejs npm

# Install uv for awsdocs MCP
RUN apk add --no-cache python3 && pip3 install uv

# Pre-install MCP packages
RUN npm install -g @modelcontextprotocol/server-github
```

Then build and push to your registry, update `main.tf` image tag.

### Option 3: Use Only Working MCPs (Pragmatic)

Keep only `onepassword` MCP active (always works), add others as needed.

---

## What to Send Me

To help diagnose your specific issue, please run and share:

```bash
# 1. Service logs
docker --context=murpheux-scarlet service logs softcraftgenia --tail 200

# 2. Check which commands exist
docker --context=murpheux-scarlet exec softcraftgenia which op
docker --context=murpheux-scarlet exec softcraftgenia which npx
docker --context=murpheux-scarlet exec softcraftgenia which uvx
docker --context=murpheux-scarlet exec softcraftgenia which node

# 3. Test onepassword MCP
docker --context=murpheux-scarlet exec softcraftgenia timeout 2 op mcp server <<<'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}'
```

This will tell us exactly which MCPs are failing and why.
