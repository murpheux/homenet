#!/bin/bash

# Test each MCP to identify which ones are failing
# Run from the agentgateway container or host

echo "🔍 Testing AgentGateway MCPs..."
echo ""

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

# Test 1Password MCP
echo -e "${YELLOW}Testing: onepassword${NC}"
if command -v op &>/dev/null; then
  if timeout 2 op mcp server <<<'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}' 2>&1 | grep -q '"jsonrpc"'; then
    echo -e "${GREEN}✅ onepassword MCP responds${NC}"
  else
    echo -e "${RED}❌ onepassword MCP failed${NC}"
  fi
else
  echo -e "${RED}❌ op command not found${NC}"
fi
echo ""

# Test GitHub MCP
echo -e "${YELLOW}Testing: github${NC}"
if command -v npx &>/dev/null; then
  if timeout 5 npx -y @modelcontextprotocol/server-github <<<'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}' 2>&1 | grep -q '"jsonrpc"'; then
    echo -e "${GREEN}✅ github MCP responds${NC}"
  else
    echo -e "${RED}❌ github MCP failed or npx missing${NC}"
  fi
else
  echo -e "${RED}❌ npx command not found${NC}"
fi
echo ""

# Test awsdocs MCP
echo -e "${YELLOW}Testing: awsdocs${NC}"
if command -v uvx &>/dev/null; then
  if timeout 5 uvx awslabs.aws-documentation-mcp-server@latest <<<'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}' 2>&1 | grep -q '"jsonrpc"'; then
    echo -e "${GREEN}✅ awsdocs MCP responds${NC}"
  else
    echo -e "${RED}❌ awsdocs MCP failed or package missing${NC}"
  fi
else
  echo -e "${RED}❌ uvx command not found${NC}"
fi
echo ""

# Test terraform MCP
echo -e "${YELLOW}Testing: terraform${NC}"
if command -v docker &>/dev/null; then
  echo -e "${YELLOW}⚠️  terraform MCP uses docker - skipping direct test${NC}"
  echo "    (requires Docker socket and seccomp profile)"
else
  echo -e "${RED}❌ docker command not found${NC}"
fi
echo ""

# Test agent-instructions MCP
echo -e "${YELLOW}Testing: agent-instructions${NC}"
if command -v node &>/dev/null; then
  if [ -f "/config/mcp-servers/agent-instructions/index.js" ]; then
    if timeout 2 node /config/mcp-servers/agent-instructions/index.js <<<'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}' 2>&1 | grep -q '"jsonrpc"'; then
      echo -e "${GREEN}✅ agent-instructions MCP responds${NC}"
    else
      echo -e "${RED}❌ agent-instructions MCP failed${NC}"
    fi
  else
    echo -e "${RED}❌ MCP server file not found${NC}"
  fi
else
  echo -e "${RED}❌ node command not found${NC}"
fi
echo ""

echo "📋 Summary:"
echo "  To run this test in container:"
echo "  docker --context=murpheux-scarlet exec softcraftgenia bash < scripts/test-mcps.sh"
echo ""
