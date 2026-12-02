PROJECT_ID ?= enterprise-rag-sandbox-dev
REGION     ?= europe-west4
ENV        ?= dev

.PHONY: tf-fmt tf-validate tf-plan tf-apply build verify

tf-fmt:
	terraform -chdir=infra fmt -check -recursive

tf-validate:
	terraform -chdir=infra init -backend=false
	terraform -chdir=infra validate

tf-plan:
	terraform -chdir=infra init
	terraform -chdir=infra plan -var="project_id=$(PROJECT_ID)" -var="region=$(REGION)" -var="environment=$(ENV)" -out=tfplan

tf-apply:
	@echo "Review infra/tfplan carefully before confirming apply."
	terraform -chdir=infra apply tfplan

build:
	./scripts/deploy.sh build

verify:
	./scripts/verify.sh
