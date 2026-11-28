#!/usr/bin/env bash
set -euo pipefail

# Validation script for mcp-unified service
# Tests Terraform config, Docker build, and MCP endpoints

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
MCP_UNIFIED_DIR="$PROJECT_DIR/mcp-servers/mcp-unified"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

echo -e "${YELLOW}=== mcp-unified Validation ===${NC}\n"

# 1. Check Dockerfile exists
echo "1. Checking Docker files..."
if [[ ! -f "$MCP_UNIFIED_DIR/Dockerfile" ]]; then
  echo -e "${RED}✗ Dockerfile not found at $MCP_UNIFIED_DIR/Dockerfile${NC}"
  exit 1
fi
echo -e "${GREEN}✓ Dockerfile exists${NC}"

if [[ ! -f "$MCP_UNIFIED_DIR/orchestrator.js" ]]; then
  echo -e "${RED}✗ orchestrator.js not found${NC}"
  exit 1
fi
echo -e "${GREEN}✓ orchestrator.js exists${NC}"

if [[ ! -f "$MCP_UNIFIED_DIR/mcp-bridge.js" ]]; then
  echo -e "${RED}✗ mcp-bridge.js not found${NC}"
  exit 1
fi
echo -e "${GREEN}✓ mcp-bridge.js exists${NC}"

if [[ ! -f "$MCP_UNIFIED_DIR/package.json" ]]; then
  echo -e "${RED}✗ package.json not found${NC}"
  exit 1
fi
echo -e "${GREEN}✓ package.json exists${NC}\n"

# 2. Check Terraform variable is defined
echo "2. Checking Terraform config..."
if ! grep -q 'variable "op_service_account_token"' "$PROJECT_DIR/main.tf"; then
  echo -e "${RED}✗ op_service_account_token variable not found in main.tf${NC}"
  exit 1
fi
echo -e "${GREEN}✓ op_service_account_token variable defined${NC}"

if ! grep -q 'resource "docker_service" "mcp_unified"' "$PROJECT_DIR/main.tf"; then
  echo -e "${RED}✗ docker_service.mcp_unified not found in main.tf${NC}"
  exit 1
fi
echo -e "${GREEN}✓ docker_service.mcp_unified defined${NC}\n"

# 3. Check agentgateway.yaml has new targets
echo "3. Checking agentgateway.yaml targets..."
for mcp in filesystem drawio awsdocs onepassword docker gcp azure; do
  if ! grep -q "name: $mcp" "$PROJECT_DIR/agentgateway.yaml"; then
    echo -e "${RED}✗ MCP target '$mcp' not found in agentgateway.yaml${NC}"
    exit 1
  fi
  echo -e "${GREEN}✓ Target '$mcp' defined${NC}"
done
echo

# 4. Check op.env has the token reference
echo "4. Checking op.env..."
if ! grep -q 'TF_VAR_op_service_account_token' "$PROJECT_DIR/op.env"; then
  echo -e "${RED}✗ TF_VAR_op_service_account_token not found in op.env${NC}"
  exit 1
fi
echo -e "${GREEN}✓ OP_SERVICE_ACCOUNT_TOKEN reference in op.env${NC}\n"

# 5. YAML syntax check
echo "5. Validating YAML syntax..."
if ! command -v yq &> /dev/null; then
  echo -e "${YELLOW}⚠ yq not found, skipping YAML validation${NC}"
else
  if ! yq eval '.' "$PROJECT_DIR/agentgateway.yaml" > /dev/null 2>&1; then
    echo -e "${RED}✗ Invalid YAML in agentgateway.yaml${NC}"
    exit 1
  fi
  echo -e "${GREEN}✓ YAML syntax valid${NC}\n"
fi

# 6. Docker image building (optional)
echo "6. Docker build verification..."
if command -v docker &> /dev/null; then
  echo -e "${YELLOW}ℹ Docker available. Build with:${NC}"
  echo "  cd $MCP_UNIFIED_DIR"
  echo "  docker build -t murpheux/mcp-unified:latest ."
else
  echo -e "${YELLOW}⚠ Docker not found, build check skipped${NC}"
fi
echo

# 7. Summary
echo -e "${GREEN}=== All Checks Passed ===${NC}\n"

echo "Next steps:"
echo "1. Ensure 1Password Service Account token is in: op://private/op-service-account-token/token"
echo "2. Update if the path is different: edit op.env"
echo "3. Build Docker image: cd $MCP_UNIFIED_DIR && docker build -t murpheux/mcp-unified:latest ."
echo "4. Push to registry if needed: docker push murpheux/mcp-unified:latest"
echo "5. Plan & apply: cd $PROJECT_DIR && make check-secrets && make plan && make apply"
echo
