#!/bin/bash

# Research script: Investigate Option B (Remote MCPs via HTTP)
# Run this to determine if agentgateway v1.7.0 supports remote MCPs

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
SCHEMA_URL="https://raw.githubusercontent.com/agentgateway/agentgateway/v1.7.0/schema/config.json"
SCHEMA_FILE="/tmp/agentgateway-schema-v1.7.0.json"

echo "🔍 Researching Option B: Remote MCPs for agentgateway v1.7.0"
echo ""

# Step 1: Download and inspect schema
echo "📥 Step 1: Downloading agentgateway v1.7.0 schema..."
if curl -sf "$SCHEMA_URL" -o "$SCHEMA_FILE"; then
  echo "✅ Schema downloaded to $SCHEMA_FILE"
else
  echo "❌ Failed to download schema. Offline or URL incorrect."
  exit 1
fi
echo ""

# Step 2: Check if schema has MCP configuration
echo "📋 Step 2: Checking MCP configuration in schema..."
if jq '.properties.mcp' "$SCHEMA_FILE" > /dev/null 2>&1; then
  echo "✅ Schema has 'mcp' property"

  # Show the structure
  echo ""
  echo "MCP Configuration Options:"
  jq '.properties.mcp' "$SCHEMA_FILE" | head -50
else
  echo "⚠️  'mcp' property not found in schema"
fi
echo ""

# Step 3: Check for 'targets' sub-property
echo "📋 Step 3: Checking MCP targets configuration..."
if jq '.properties.mcp.properties.targets' "$SCHEMA_FILE" > /dev/null 2>&1; then
  echo "✅ Schema has 'mcp.targets' property"

  echo ""
  echo "Targets allowed types:"
  jq '.properties.mcp.properties.targets' "$SCHEMA_FILE" | head -100
else
  echo "⚠️  'mcp.targets' not found"
fi
echo ""

# Step 4: Look for 'server' or 'http' or 'remote' in targets
echo "📋 Step 4: Checking for remote MCP support..."
echo ""

echo "🔍 Searching for 'server' in targets schema..."
if jq '.properties.mcp.properties.targets' "$SCHEMA_FILE" | grep -i "server" > /dev/null; then
  echo "✅ FOUND: 'server' property (HTTP remote MCPs supported!)"
else
  echo "❌ NOT FOUND: 'server' property"
fi

echo ""
echo "🔍 Searching for 'http' in targets schema..."
if jq '.properties.mcp.properties.targets' "$SCHEMA_FILE" | grep -i "http" > /dev/null; then
  echo "✅ FOUND: 'http' property"
else
  echo "❌ NOT FOUND: 'http' property"
fi

echo ""
echo "🔍 Searching for 'remote' in targets schema..."
if jq '.properties.mcp.properties.targets' "$SCHEMA_FILE" | grep -i "remote" > /dev/null; then
  echo "✅ FOUND: 'remote' property"
else
  echo "❌ NOT FOUND: 'remote' property"
fi

echo ""
echo "🔍 Searching for 'stdio' in targets schema..."
if jq '.properties.mcp.properties.targets' "$SCHEMA_FILE" | grep -i "stdio" > /dev/null; then
  echo "✅ FOUND: 'stdio' property (we know this works)"
else
  echo "❌ NOT FOUND: 'stdio' property"
fi

# Step 5: Show full targets schema
echo ""
echo "════════════════════════════════════════════════════════════"
echo "Complete MCP Targets Schema:"
echo "════════════════════════════════════════════════════════════"
jq '.properties.mcp.properties.targets' "$SCHEMA_FILE" | head -200

# Step 6: Research summary
echo ""
echo "════════════════════════════════════════════════════════════"
echo "RESEARCH SUMMARY"
echo "════════════════════════════════════════════════════════════"
echo ""
echo "✅ Schema downloaded and analyzed"
echo ""
echo "Next steps:"
echo "1. Check the output above for 'server', 'http', or 'remote' properties"
echo "2. If found: Option B (Remote MCPs) is POSSIBLE ✅"
echo "3. If not found: Option B won't work, use Option A (Custom Image) ❌"
echo ""
echo "Detailed output saved to: $SCHEMA_FILE"
echo ""
echo "To view full schema:"
echo "  jq . $SCHEMA_FILE | less"
echo ""
