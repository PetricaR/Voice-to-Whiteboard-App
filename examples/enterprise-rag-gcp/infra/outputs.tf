output "artifact_registry_url" {
  description = "Docker image repository URI for gcloud builds submit."
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.containers.repository_id}"
}

output "app_url" {
  description = "HTTPS endpoint of Cloud Run service (RAG Assistant API)."
  value       = google_cloud_run_v2_service.app.uri
}

output "app_sa_email" {
  description = "Runtime service account email for RAG Assistant API."
  value       = google_service_account.app_sa.email
}

output "vpc_network_id" {
  description = "VPC network resource ID."
  value       = google_compute_network.main.id
}

output "gcs_bucket" {
  description = "Cloud Storage bucket name (Raw Documents)."
  value       = google_storage_bucket.gcs.name
}

output "alloydb_private_ip" {
  description = "AlloyDB primary instance private IP (Vector Store)."
  value       = google_alloydb_instance.alloydb_primary.ip_address
}
