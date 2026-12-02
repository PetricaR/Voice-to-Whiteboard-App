# Private VPC & Subnetwork
# Cloud Foundation Fabric equivalent: https://github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/net-vpc
# Terraform Google Modules equivalent: https://registry.terraform.io/modules/terraform-google-modules/network/google/latest

resource "google_compute_network" "main" {
  project                 = var.project_id
  name                    = "${var.name_prefix}-${var.environment}-vpc"
  auto_create_subnetworks = false

  depends_on = [google_project_service.enabled]
}

resource "google_compute_subnetwork" "app" {
  project                  = var.project_id
  name                     = "${var.name_prefix}-${var.environment}-app"
  ip_cidr_range            = "10.10.0.0/20"
  region                   = var.region
  network                  = google_compute_network.main.id
  private_ip_google_access = true
}

resource "google_compute_global_address" "private_service_range" {
  project       = var.project_id
  name          = "${var.name_prefix}-${var.environment}-psa-range"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 16
  network       = google_compute_network.main.id

  depends_on = [google_project_service.enabled]
}

resource "google_service_networking_connection" "private_vpc_connection" {
  network                 = google_compute_network.main.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.private_service_range.name]
}
