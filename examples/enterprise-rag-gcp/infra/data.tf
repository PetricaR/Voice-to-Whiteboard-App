# Stateful data, messaging, vector storage & secret containers.

# Secret container (populate secret version out-of-band; never commit secret values)
# Cloud Foundation Fabric equivalent: https://github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/secret-manager
resource "google_secret_manager_secret" "runtime_config" {
  project   = var.project_id
  secret_id = "${var.name_prefix}-${var.environment}-runtime-config"
  labels    = local.common_labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.enabled]
}

# AlloyDB for PostgreSQL + pgvector / ScaNN (Vector Store)
# Cloud Foundation Fabric equivalent: https://github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/alloydb
# Terraform Google Modules equivalent: https://registry.terraform.io/modules/GoogleCloudPlatform/alloy-db/google/latest
resource "random_password" "alloydb_admin" {
  length  = 24
  special = false
}

resource "google_secret_manager_secret" "alloydb_admin_password" {
  project   = var.project_id
  secret_id = "${var.name_prefix}-alloydb-admin-pwd-${var.environment}"
  labels    = local.common_labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.enabled]
}

resource "google_secret_manager_secret_version" "alloydb_admin_password" {
  secret      = google_secret_manager_secret.alloydb_admin_password.id
  secret_data = random_password.alloydb_admin.result
}

resource "google_alloydb_cluster" "alloydb" {
  project         = var.project_id
  cluster_id      = "${var.name_prefix}-alloydb-${var.environment}"
  location        = var.region
  deletion_policy = var.deletion_protection ? "DEFAULT" : "FORCE"
  labels          = local.common_labels

  network_config {
    network = google_compute_network.main.id
  }

  initial_user {
    user     = "postgres"
    password = random_password.alloydb_admin.result
  }

  depends_on = [google_service_networking_connection.private_vpc_connection, google_project_service.enabled]
}

resource "google_alloydb_instance" "alloydb_primary" {
  cluster       = google_alloydb_cluster.alloydb.name
  instance_id   = "primary"
  instance_type = "PRIMARY"
  labels        = local.common_labels

  database_flags = {
    "scann.enable_index_scan" = "on"
  }

  machine_config {
    cpu_count = var.environment == "prod" ? 4 : 2
  }
}

# Cloud Storage Bucket (Raw Documents)
# Cloud Foundation Fabric equivalent: https://github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/gcs
# Terraform Google Modules equivalent: https://registry.terraform.io/modules/terraform-google-modules/cloud-storage/google/latest
resource "google_storage_bucket" "gcs" {
  project                     = var.project_id
  name                        = "${var.project_id}-${var.name_prefix}-gcs-${var.environment}"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = var.environment != "prod"
  labels                      = local.common_labels

  versioning {
    enabled = true
  }

  depends_on = [google_project_service.enabled]
}

# Document AI Layout/OCR Processor (Document Parser)
resource "google_document_ai_processor" "docai" {
  project      = var.project_id
  location     = "eu"
  display_name = "${var.name_prefix}-docai-${var.environment}"
  type         = "OCR_PROCESSOR"

  depends_on = [google_project_service.enabled]
}
