#!/usr/bin/env bash
# Read-only post-deployment verification script for Enterprise RAG & Document Processing.
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-enterprise-rag-sandbox-dev}"
REGION="${REGION:-europe-west4}"
SERVICE_NAME="${SERVICE_NAME:-enterprise-rag-documen-app-dev}"

echo "1. Checking Cloud Run service status..."
URL="$(gcloud run services describe "${SERVICE_NAME}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --format='value(status.url)')"
echo "   Service URL: ${URL}"

echo "2. Verifying authenticated /healthz endpoint (OIDC identity token)..."
TOKEN="$(gcloud auth print-identity-token)"
curl --fail --silent --show-error \
  -H "Authorization: Bearer ${TOKEN}" \
  "${URL}/healthz"
echo ""

echo "3. Checking unauthenticated access is rejected by default (expect HTTP 401/403)..."
HTTP_CODE="$(curl --silent --output /dev/null --write-out '%{http_code}' "${URL}/healthz")"
echo "   Unauthenticated HTTP status: ${HTTP_CODE}"
if [[ "${HTTP_CODE}" == "200" ]]; then
  echo "   WARNING: Service allows unauthenticated access. Confirm allow_unauthenticated=true was intentional."
fi

echo "Verification complete."
