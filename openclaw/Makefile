OP_RUN := op run --env-file=op.env --
TF     := terraform

SERVICE ?= softcraftra
DOCKER  := docker --context murpheux-scarlet

.PHONY: init fmt validate lint check-secrets plan apply destroy status logs

init:
	$(TF) init -input=false

fmt:
	$(TF) fmt -recursive

validate:
	$(TF) validate

# shellcheck only runs when a scripts/ directory exists.
lint: fmt validate
	@if ls scripts/*.sh >/dev/null 2>&1; then shellcheck scripts/*.sh; else echo "no scripts/ to shellcheck"; fi

# Shape of the op.env secrets (length, whitespace, duplicates); values never printed.
check-secrets:
	$(OP_RUN) bash ../scripts/describe-secrets.sh TF_VAR_gateway_token TF_VAR_agentgateway_api_key

# No saved plan file: a tfplan would contain the secrets in plaintext.
plan:
	$(OP_RUN) $(TF) plan -input=false

apply:
	$(OP_RUN) $(TF) apply -input=false -auto-approve

# Task history incl. failure reasons (pause keeps failed tasks).
status:
	$(DOCKER) service ps $(SERVICE) --no-trunc

logs:
	$(DOCKER) service logs --tail 200 --timestamps $(SERVICE)

# Removes the service and overlay network. The local volume on the pinned node is kept.
# Prompts for "yes".
destroy:
	@echo "WARNING: removes the openclaw service and network; gateway goes offline."
	$(OP_RUN) $(TF) destroy
