# Container Registry, Compute Services & Edge Load Balancing.

# Artifact Registry Docker repository for workload images
# Cloud Foundation Fabric equivalent: https://github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/artifact-registry
resource "google_artifact_registry_repository" "containers" {
  project       = var.project_id
  location      = var.region
  repository_id = "${var.name_prefix}-${var.environment}"
  description   = "Container images for ${var.name_prefix}"
  format        = "DOCKER"
  labels        = local.common_labels

  depends_on = [google_project_service.enabled]
}

# Cloud Run v2 Service (RAG Assistant API)
# Cloud Foundation Fabric equivalent: https://github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/cloud-run-v2
# Terraform Google Modules equivalent: https://registry.terraform.io/modules/GoogleCloudPlatform/cloud-run/google/latest
resource "google_cloud_run_v2_service" "app" {
  project             = var.project_id
  name                = "${var.name_prefix}-app-${var.environment}"
  location            = var.region
  deletion_protection = var.deletion_protection
  ingress             = "INGRESS_TRAFFIC_ALL"
  labels              = local.common_labels

  template {
    service_account = google_service_account.app_sa.email

    scaling {
      min_instance_count = var.environment == "prod" ? 1 : 0
      max_instance_count = var.max_instances
    }

    vpc_access {
      network_interfaces {
        network    = google_compute_network.main.id
        subnetwork = google_compute_subnetwork.app.id
      }
      egress = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = var.container_image

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "1Gi"
        }
      }

      env {
        name  = "GOOGLE_CLOUD_PROJECT"
        value = var.project_id
      }
      env {
        name  = "GOOGLE_CLOUD_LOCATION"
        value = var.region
      }
      env {
        name  = "ENVIRONMENT"
        value = var.environment
      }
      env {
        name  = "OTEL_SERVICE_NAME"
        value = "app"
      }
      env {
        name  = "GOOGLE_GENAI_USE_VERTEXAI"
        value = "TRUE"
      }
      env {
        name  = "GCS_BUCKET_NAME"
        value = google_storage_bucket.gcs.name
      }
      env {
        name  = "ALLOYDB_HOST"
        value = google_alloydb_instance.alloydb_primary.ip_address
      }
      env {
        name  = "DOCAI_PROCESSOR_NAME"
        value = google_document_ai_processor.docai.name
      }

      startup_probe {
        http_get {
          path = "/healthz"
        }
      }

      liveness_probe {
        http_get {
          path = "/healthz"
        }
      }
    }
  }

  depends_on = [google_project_service.enabled]
}

resource "google_cloud_run_v2_service_iam_member" "app_public_invoker" {
  count    = var.allow_unauthenticated ? 1 : 0
  project  = google_cloud_run_v2_service.app.project
  location = google_cloud_run_v2_service.app.location
  name     = google_cloud_run_v2_service.app.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}
