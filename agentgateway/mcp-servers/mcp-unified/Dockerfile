# Multi-MCP unified service (filesystem, drawio, awsdocs, onepassword, docker, gcp, azure)
# Runs all 7 MCPs as stdio subprocesses with pm2, exposed via HTTP bridge on ports 8081-8087
FROM node:22-alpine AS base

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

# Install uv (fast Python package manager and runner)
# Used by uvx to run awslabs.aws-documentation-mcp-server and mcp-server-docker
# The installer puts uv in ~/.local/bin and updates ~/.bashrc, but we need to ensure it's available
RUN curl -LsSf https://astral.sh/uv/install.sh | sh \
    && mkdir -p /usr/local/bin \
    && ln -sf /root/.local/bin/uv /usr/local/bin/uv \
    && ln -sf /root/.local/bin/uvx /usr/local/bin/uvx \
    && uv --version \
    && uvx --version

# 1Password CLI: Not available in Alpine standard repos
# The onepassword MCP will be skipped at runtime if OP_SERVICE_ACCOUNT_TOKEN is not set
# Note: If you need to use the onepassword MCP, you must provide OP_SERVICE_ACCOUNT_TOKEN env var
# and handle authentication outside the container

# Install npm packages globally: pm2 and MCP bridge dependencies
RUN npm install -g pm2 express http-proxy-middleware debug

# Pre-install MCP packages to avoid startup delay (optional, can also install on first run)
# Install filesystem MCP
RUN npm install -g @modelcontextprotocol/server-filesystem

# Install docker MCP via npm (gcp and azure as well, if available)
RUN npm install -g @modelcontextprotocol/server-docker 2>/dev/null || true

# Azure and GCP MCPs (may not be on npm; handled via npx -y in orchestrator)
# drawio MCP (try both naming conventions)
RUN npm install -g @drawio/mcp 2>/dev/null || npm install -g @next-ai-drawio/mcp-server 2>/dev/null || true

# AWS Docs and others will be fetched at runtime via uvx/npx -y

# Set working directory and copy application files
WORKDIR /app
COPY orchestrator.js /app/
COPY mcp-bridge.js /app/
COPY package.json /app/

# Install local dependencies (express, debug, etc.)
RUN npm install

# Expose ports 8088-8094 for MCPs
EXPOSE 8088 8089 8090 8091 8092 8093 8094

# Set environment defaults (OP_SERVICE_ACCOUNT_TOKEN and others passed at runtime)
ENV NODE_ENV=production \
    TZ=America/Edmonton \
    PATH="/usr/local/bin:/root/.cargo/bin:/root/.local/bin:${PATH}"

# Ensure pm2 is in PATH
RUN which pm2

# Health check: curl localhost:8081 (filesystem MCP bridge) should respond
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD curl -f http://localhost:8081/health || exit 1

# Start orchestrator (runs MCPs via pm2, bridges to HTTP)
CMD ["node", "orchestrator.js"]
