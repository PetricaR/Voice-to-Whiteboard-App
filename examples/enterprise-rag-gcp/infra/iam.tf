# Dedicated least-privilege Service Accounts & edge-derived IAM bindings.
# Reference: https://github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/iam-service-account

resource "google_service_account" "app_sa" {
  project      = var.project_id
  account_id   = "app-sa"
  display_name = "RAG Assistant API Runtime SA"
  description  = "Least-privilege runtime identity for RAG Assistant API (Voice Whiteboard Studio)"

  depends_on = [google_project_service.enabled]
}

locals {
  app_sa_roles = toset([
    "roles/logging.logWriter",            # Emit structured logs to Cloud Logging
    "roles/monitoring.metricWriter",      # Write workload metrics to Cloud Monitoring
    "roles/cloudtrace.agent",             # Export OpenTelemetry spans to Cloud Trace
    "roles/alloydb.client",               # Connect to AlloyDB (Vector Store)
    "roles/aiplatform.user",              # Invoke Vertex AI / Gemini (LLM Grounding)
    "roles/secretmanager.secretAccessor", # Read runtime secrets from Secret Manager
    "roles/storage.objectUser",           # Read/write Cloud Storage (Raw Documents)
    "roles/documentai.apiUser",           # Call Document AI processor (Document Parser)
  ])
}

resource "google_project_iam_member" "app_sa_roles" {
  for_each = local.app_sa_roles

  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.app_sa.email}"
}
