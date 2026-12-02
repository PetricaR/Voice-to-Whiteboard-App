# Generated from Voice Whiteboard Studio
# Run: terraform fmt -check && terraform init -backend=false && terraform validate

terraform {
  required_version = ">= 1.6.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }

  # Uncomment after creating your GCS state bucket (one-time per project):
  # gcloud storage buckets create gs://<PROJECT_ID>-tfstate --location=<REGION> --uniform-bucket-level-access
  # backend "gcs" {
  #   bucket = "<PROJECT_ID>-tfstate"
  #   prefix = "enterprise-rag-documen/terraform/state"
  # }
}

provider "google" {
  project = var.project_id
  region  = var.region
}
