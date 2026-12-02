# Step-by-Step GCP Sandbox Setup & Real-Time Infrastructure Logs — Enterprise RAG & Document Processing

This guide takes you from zero to a verified Google Cloud sandbox project with real-time infrastructure logs.

## Step 1 — Create an Isolated GCP Sandbox Project & Billing Budget

```bash
# 1. Authenticate gcloud & Application Default Credentials (for Terraform)
gcloud auth login
gcloud auth application-default login

# 2. Create a dedicated sandbox project (never test against production!)
export PROJECT_ID="enterprise-rag-sandbox-dev"
export REGION="europe-west4"
gcloud projects create "$PROJECT_ID" --name="Enterprise RAG & Document Pr"
gcloud config set project "$PROJECT_ID"
gcloud auth application-default set-quota-project "$PROJECT_ID"

# 3. Link your billing account (list billing accounts first)
gcloud billing accounts list
export BILLING_ACCOUNT_ID="<YOUR_BILLING_ACCOUNT_ID>"
gcloud billing projects link "$PROJECT_ID" --billing-account="$BILLING_ACCOUNT_ID"

# 4. Set a safety budget alert (e.g., $25/month) in Cloud Billing
# Console: https://console.cloud.google.com/billing/budgets
```

## Step 2 — Create a GCS Bucket for Terraform Remote State

```bash
gcloud services enable storage.googleapis.com serviceusage.googleapis.com --project="$PROJECT_ID"
gcloud storage buckets create "gs://${PROJECT_ID}-tfstate" \
  --project="$PROJECT_ID" \
  --location="$REGION" \
  --uniform-bucket-level-access
gcloud storage buckets update "gs://${PROJECT_ID}-tfstate" --versioning
```

Uncomment the `backend "gcs"` block in `infra/versions.tf` and set `bucket = "${PROJECT_ID}-tfstate"`.

## Step 3 — Validate Offline & Preview Exact Cloud Changes (Zero Mutations)

```bash
cp infra/terraform.tfvars.example infra/terraform.tfvars
# Update project_id in infra/terraform.tfvars if different from enterprise-rag-sandbox-dev

make tf-fmt
make tf-validate
PROJECT_ID="$PROJECT_ID" REGION="$REGION" make tf-plan
```

Review every resource to be created (14 APIs, least-privilege IAM service accounts, networking, data stores, compute).

## Step 4 — Watch Real-Time Infrastructure Logs While Applying

Open **two terminals** (or use the **Setup Wizard** tab inside Voice Whiteboard Studio):

**Terminal A — Stream live GCP Cloud Audit Logs (control-plane infrastructure events):**
```bash
gcloud alpha logging tail 'logName:"cloudaudit.googleapis.com"' \
  --project="$PROJECT_ID" \
  --format="table(timestamp,protoPayload.authenticationInfo.principalEmail,protoPayload.serviceName,protoPayload.methodName,protoPayload.resourceName)"
```
*(Or fetch recent audit entries anytime without alpha:)*
```bash
gcloud logging read 'logName:"cloudaudit.googleapis.com"' \
  --project="$PROJECT_ID" \
  --limit=30 \
  --format="table(timestamp,protoPayload.serviceName,protoPayload.methodName,protoPayload.resourceName)"
```

**Terminal B — Apply the reviewed Terraform plan & build the app container:**
```bash
# Human-approved apply from saved plan
make tf-apply

# Build & push your application container via Cloud Build
PROJECT_ID="$PROJECT_ID" REGION="$REGION" make build

# Verify authenticated /healthz and IAM boundaries
PROJECT_ID="$PROJECT_ID" REGION="$REGION" make verify
```

## Step 5 — Clean Sandbox Teardown (Optional)

```bash
terraform -chdir=infra destroy -var="project_id=$PROJECT_ID" -var="region=$REGION" -var="environment=dev"
```
