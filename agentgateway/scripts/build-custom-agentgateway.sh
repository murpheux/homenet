#!/bin/bash
# Build custom agentgateway image with Python + uvx support
# Usage: bash scripts/build-custom-agentgateway.sh [registry-url] [tag]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

# Defaults
REGISTRY="${1:-cr.agentgateway.dev}"
TAG="${2:-v1.7.0-custom}"
IMAGE_NAME="${REGISTRY}/agentgateway:${TAG}"

echo "🐳 Building custom agentgateway image"
echo "📦 Image: $IMAGE_NAME"
echo ""

# Step 1: Build the image
echo "📥 Building Docker image from Dockerfile.agentgateway..."
docker build \
  --file "$PROJECT_DIR/Dockerfile.agentgateway" \
  --tag "$IMAGE_NAME" \
  --progress=plain \
  "$PROJECT_DIR"

if [ $? -eq 0 ]; then
  echo "✅ Build successful"
else
  echo "❌ Build failed"
  exit 1
fi
echo ""

# Step 2: Verify the image
echo "🔍 Verifying image..."
docker run --rm "$IMAGE_NAME" --version
echo ""

# Step 3: Prompt to push
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "✅ Image built successfully: $IMAGE_NAME"
echo ""
echo "Next steps:"
echo ""
echo "1. Test locally (optional):"
echo "   docker run --rm $IMAGE_NAME --help"
echo ""
echo "2. Push to registry:"
echo "   docker push $IMAGE_NAME"
echo ""
echo "3. Deploy to Swarm:"
echo "   op run --env-file=op.env -- terraform apply"
echo ""
echo "Or run all steps:"
echo "   docker push $IMAGE_NAME && op run --env-file=op.env -- terraform apply"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
