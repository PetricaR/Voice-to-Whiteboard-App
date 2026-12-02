#!/usr/bin/env bash
# Safe deployment helper for Enterprise RAG & Document Processing.
# Usage:
#   PROJECT_ID=<your-sandbox-project> ./scripts/deploy.sh validate
#   PROJECT_ID=<your-sandbox-project> ./scripts/deploy.sh plan
#   PROJECT_ID=<your-sandbox-project> ./scripts/deploy.sh build
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-enterprise-rag-sandbox-dev}"
REGION="${REGION:-europe-west4}"
ENVIRONMENT="${ENVIRONMENT:-dev}"
REPO="enterprise-rag-documen-${ENVIRONMENT}"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/app:$(git rev-parse --short HEAD 2>/dev/null || echo latest)"

case "${1:-help}" in
  validate)
    terraform -chdir=infra fmt -check -recursive
    terraform -chdir=infra init -backend=false
    terraform -chdir=infra validate
    ;;
  plan)
    terraform -chdir=infra init
    terraform -chdir=infra plan \
      -var="project_id=${PROJECT_ID}" \
      -var="region=${REGION}" \
      -var="environment=${ENVIRONMENT}" \
      -out=tfplan
    echo "Plan saved to infra/tfplan. Inspect carefully, then run: terraform -chdir=infra apply tfplan"
    ;;
  build)
    gcloud builds submit \
      --project="${PROJECT_ID}" \
      --region="${REGION}" \
      --tag="${IMAGE}" \
      -f app/Dockerfile .
    echo "Built image: ${IMAGE}"
    echo "Pass -var="container_image=${IMAGE}" to terraform plan/apply."
    ;;
  *)
    echo "Usage: PROJECT_ID=<gcp-project> $0 {validate|plan|build}"
    exit 1
    ;;
esac
