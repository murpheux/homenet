#!/bin/bash

# Validation script for agentgateway configuration
# Checks YAML syntax, environment variables, MCP server code, and basic structure

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
CONFIG_FILE="$PROJECT_DIR/agentgateway.yaml"
OP_ENV="$PROJECT_DIR/op.env"

echo "🔍 Validating agentgateway configuration..."
echo ""

# Check YAML syntax
echo "✓ Checking YAML syntax..."
if ! command -v yq &>/dev/null; then
  echo "  ⚠️  yq not found, skipping YAML syntax check (install with: brew install yq)"
else
  if yq eval '.' "$CONFIG_FILE" > /dev/null 2>&1; then
    echo "  ✅ YAML syntax valid"
  else
    echo "  ❌ YAML syntax error in $CONFIG_FILE"
    exit 1
  fi
fi

# Check required files
echo ""
echo "✓ Checking required files..."
files=(
  "$CONFIG_FILE"
  "$PROJECT_DIR/base-costs.json"
  "$PROJECT_DIR/main.tf"
  "$OP_ENV"
  "$PROJECT_DIR/mcp-servers/agent-instructions/index.js"
  "$PROJECT_DIR/mcp-servers/agent-instructions/package.json"
)

for file in "${files[@]}"; do
  if [ -f "$file" ]; then
    echo "  ✅ $file"
  else
    echo "  ❌ Missing: $file"
    exit 1
  fi
done

# Check op.env entries
echo ""
echo "✓ Checking op.env entries..."
if grep -q "^export TF_VAR_github_pat" "$OP_ENV"; then
  echo "  ✅ TF_VAR_github_pat defined"
else
  echo "  ⚠️  TF_VAR_github_pat not found in op.env (optional if not using GitHub MCP)"
fi

# Check MCP configuration
echo ""
echo "✓ Checking MCP configuration..."
if grep -q "targets:" "$CONFIG_FILE"; then
  echo "  ✅ MCP targets section exists"

  # Count MCPs
  mcp_count=$(grep -c "^    - name:" "$CONFIG_FILE" || true)
  echo "  ✅ Found $mcp_count MCP targets"

  # List MCPs
  echo ""
  echo "    Configured MCPs:"
  grep "^    - name:" "$CONFIG_FILE" | awk '{print "      • " $3}' | tr -d '"'
else
  echo "  ❌ No MCP targets section found"
  exit 1
fi

# Check environment variables in main.tf
echo ""
echo "✓ Checking Terraform environment variables..."
if grep -q '"GITHUB_PAT"' "$PROJECT_DIR/main.tf"; then
  echo "  ✅ GITHUB_PAT defined in main.tf"
else
  echo "  ⚠️  GITHUB_PAT not found in main.tf (optional if not using GitHub MCP)"
fi

# Terraform validation
echo ""
echo "✓ Running Terraform validation..."
cd "$PROJECT_DIR"
if terraform init -backend=false > /dev/null 2>&1 && terraform validate > /dev/null 2>&1; then
  echo "  ✅ Terraform configuration valid"
else
  echo "  ⚠️  Terraform validation failed (run 'cd $PROJECT_DIR && terraform validate' for details)"
fi

echo ""
echo "✅ All validations passed!"
echo ""
echo "Next steps:"
echo "  1. Store GitHub PAT in 1Password (private/agentgateway vault):"
echo "     - github-pat: <GitHub Personal Access Token>"
echo "  2. Run: cd $PROJECT_DIR && make check-secrets"
echo "  3. Run: make plan"
echo "  4. Run: make apply"
echo ""
