variable "project_id" {
  description = "Target Google Cloud project ID (use an isolated dev/sandbox project first)."
  type        = string
}

variable "region" {
  description = "Primary Google Cloud region."
  type        = string
  default     = "europe-west4"
}

variable "environment" {
  description = "Deployment environment (dev, staging, prod)."
  type        = string
  default     = "dev"

  validation {
    condition     = contains(["dev", "staging", "prod"], var.environment)
    error_message = "environment must be one of: dev, staging, prod."
  }
}

variable "name_prefix" {
  description = "Short DNS-safe prefix for created resources."
  type        = string
  default     = "enterprise-rag-documen"
}

variable "deletion_protection" {
  description = "Protect stateful resources and services from accidental terraform destroy."
  type        = bool
  default     = false
}

variable "container_image" {
  description = "Container image URI for Cloud Run services (replace with Artifact Registry image after first build)."
  type        = string
  default     = "us-docker.pkg.dev/cloudrun/container/hello"
}

variable "max_instances" {
  description = "Upper autoscaling ceiling for Cloud Run services (cost guardrail)."
  type        = number
  default     = 5
}

variable "allow_unauthenticated" {
  description = "Allow unauthenticated public HTTPS invocation on ingress Cloud Run services."
  type        = bool
  default     = false
}
