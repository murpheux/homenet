# Multi-MCP unified service (filesystem, drawio, awsdocs, onepassword, docker, gcp; azure disabled)
# Runs 6 enabled MCPs as stdio subprocesses (spawned by orchestrator.js), exposed via HTTP bridges on ports 8088-8093; aggregate /health on 8080. The azure MCP is disabled in orchestrator.js
# Base pinned to digest (container holds the Docker socket): bump the tag and digest together.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS base

# Install system dependencies: Python 3.12, Rust/Cargo, curl, git, build tools
RUN apk add --no-cache \
    python3 \
    python3-dev \
    py3-pip \
    rust \
    cargo \
    curl \
    git \
    bash \
    build-base \
    openssl-dev \
    unzip \
    && ln -sf /usr/bin/python3 /usr/bin/python

# uv, copied from a digest-pinned upstream image (no curl|sh). ghcr.io/astral-sh/uv:0.13.10
# (index digest below, resolved with `docker buildx imagetools inspect`).
COPY --from=ghcr.io/astral-sh/uv:0.13.10@sha256:a3ea1357342c1a4bf9a0c53a3deb1b55379aefa037338d8113d5771efa01774f /uv /uvx /bin/

# Python MCPs baked at build time at pinned versions; nothing is fetched from PyPI at
# runtime (UV_OFFLINE=1 below). The console scripts are listed so the names the
# orchestrator launches are verified, not guessed. Versions come from `uv tool install` below.
ENV UV_TOOL_BIN_DIR=/usr/local/bin
#
# Python `mcp` SDK is pinned EXACTLY to 1.30.0 (what the 1.2.6 image shipped). This bound exists
# because mcp v2 drops `initialize`, which breaks the gateway's federation intersection.
# Python `mcp` SDK is held below v2: v2 dropped the `initialize` handshake, so these servers
# speak ONLY the stateless 2026-07-28 revision and reject initialize with -32022. One such
# target collapses agentgateway's federated /mcp protocol-version intersection to
# ["2026-07-28"] and the gateway then refuses initialize for every legacy client. Same
# workaround as the agentgateway docs' `--with mcp<2` for mcp-server-time.
# Versions are the newest releases that still allow mcp 1.x (awslabs ...-server 1.2.0-1.2.7 and
# mcp-server-docker 0.3.0 hard-require mcp>=2). Do NOT bump without re-checking `initialize`.
RUN printf 'mcp==1.30.0\n' > /tmp/mcp-constraints.txt \
    && uv tool install --constraint /tmp/mcp-constraints.txt awslabs.aws-documentation-mcp-server==1.1.30 \
    && uv tool install --constraint /tmp/mcp-constraints.txt mcp-server-docker==0.2.1 \
    && rm /tmp/mcp-constraints.txt \
    && echo "--- installed console scripts:" && ls -la /usr/local/bin | grep -E 'awslabs|mcp-server'

# 1Password CLI static binary (not in Alpine repos). Needed as a dependency of
# onepassword-mcp-server (it shells out to `op`); `op` itself has no MCP subcommand. 1Password publishes no sha256 file
# (only detached GPG signatures), so the hashes of the exact v2.30.3 zips are recorded
# here as the pin (computed 2026-11-28 from cache.agilebits.com):
#   amd64 a16307ebcecb40fd091d7a6ff4f0c380c3c0897c4f4616de2c5d285e57d5ee28
#   arm64 39bd361b2cd4819ea757583624eeda33f6062ba5ccfc2b90ad0764aed94cd1c4
# At runtime the orchestrator skips the onepassword MCP if its server binary is absent.
ARG TARGETARCH
RUN set -eu; arch="${TARGETARCH:-amd64}"; \
    case "$arch" in \
      amd64) sum=a16307ebcecb40fd091d7a6ff4f0c380c3c0897c4f4616de2c5d285e57d5ee28 ;; \
      arm64) sum=39bd361b2cd4819ea757583624eeda33f6062ba5ccfc2b90ad0764aed94cd1c4 ;; \
      *) echo "unsupported arch $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://cache.agilebits.com/dist/1P/op2/pkg/v2.30.3/op_linux_${arch}_v2.30.3.zip" -o /tmp/op.zip; \
    echo "${sum}  /tmp/op.zip" | sha256sum -c -; \
    unzip -o /tmp/op.zip op -d /usr/local/bin; \
    chmod +x /usr/local/bin/op; \
    rm -f /tmp/op.zip; \
    op --version

# Default root for the filesystem MCP (override with a volume at /workspace)
RUN mkdir -p /workspace

# MCP packages, pinned. This container gets the host Docker socket (root-equivalent
# host control), so nothing npm-based may be resolved at runtime. They are pinned exactly
# in package.json + package-lock.json and installed below with `npm ci --ignore-scripts`
# (no floating transitive deps, no install scripts). Pins (resolved 2026-11-28):
#   @modelcontextprotocol/server-filesystem 2.4.1  (bin: mcp-server-filesystem)
#   @drawio/mcp                             1.13.1 (bin: drawio-mcp)
#   gcp-mcp                                 1.0.2  (bin: gcp-mcp)
#   @azure-devops/mcp                       2.11.1 (bin: mcp-server-azuredevops)
#   onepassword-mcp-server                  0.5.4  (bin: onepassword-mcp-server)
# orchestrator.js runs these binaries directly (no npx). The Python MCPs are pinned by the
# `uv tool install` block above (awslabs.aws-documentation-mcp-server==1.1.30,
# mcp-server-docker==0.2.1, mcp==1.30.0).
# azure-devops is inert while the azure MCP is disabled; kept so re-enabling needs no image change.

# Set working directory and copy application files
WORKDIR /app
COPY orchestrator.js /app/
COPY mcp-bridge.js /app/
COPY package.json package-lock.json /app/

# Install locked dependencies (orchestrator libs + the MCP packages above); no scripts.
RUN npm ci --ignore-scripts
ENV PATH="/app/node_modules/.bin:${PATH}"

# 8080: aggregated /health; 8088-8093: per-MCP HTTP bridges
EXPOSE 8080 8088 8089 8090 8091 8092 8093

# Set environment defaults (OP_SERVICE_ACCOUNT_TOKEN and others passed at runtime)
ENV UV_OFFLINE=1 \
    NODE_ENV=production \
    TZ=America/Edmonton \
    PATH="/usr/local/bin:/root/.cargo/bin:/root/.local/bin:${PATH}"

# Health check: aggregated orchestrator endpoint (200 when at least one MCP bridge is up)
HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
    CMD curl -fsS http://localhost:8080/health || exit 1

# Start orchestrator (spawns MCPs, bridges to HTTP)
CMD ["node", "orchestrator.js"]
