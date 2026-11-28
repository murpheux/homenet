OP_RUN  := op run --env-file=op.env --
TF      := terraform
VARS    := TF_VAR_anthropic_api_key TF_VAR_claude_enterprise_api_key TF_VAR_deepseek_api_key \
           TF_VAR_openai_api_key TF_VAR_openrouter_api_key TF_VAR_gemini_api_key \
           TF_VAR_lm_studio_api_key \
           TF_VAR_azure_devops_org TF_VAR_azure_devops_email TF_VAR_azure_devops_pat \
           TF_VAR_gcp_service_account_json \
           TF_VAR_session_key  # session_key: 64 is the only valid length
DOCKER  := docker --context=murpheux-scarlet
SERVICE := softcraftgenia
# The docker provider requires a secret_id to mount a Swarm secret. The 1Password token
# secret is created out-of-band (secret-create), so Terraform gets only its opaque ID
# (never the value) via TF_VAR; the plaintext never enters Terraform state.
OP_SECRET_ENV := TF_VAR_op_token_secret_id=$$($(DOCKER) secret inspect --format '{{.ID}}' op_service_account_token)

.PHONY: init fmt validate lint check-secrets secret-create plan apply reload status logs destroy

init:
	$(TF) init -input=false

fmt:
	$(TF) fmt -recursive

validate:
	$(TF) validate

lint: fmt validate

# Shape of the op.env secrets (length, whitespace, hash-like, duplicates); values never printed.
check-secrets:
	$(OP_RUN) bash ../scripts/describe-secrets.sh $(VARS)

# Creates the Swarm secret mounted by mcp-unified at /run/secrets/op_service_account_token.
# Value comes from op.env via TF_VAR_op_service_account_token and is piped on stdin, never
# printed. Swarm secrets are immutable: if it already exists this FAILS (it never overwrites).
# To rotate: `docker secret rm` is deliberately manual (it needs the service updated first).
secret-create:
	$(OP_RUN) sh -c '[ -n "$$TF_VAR_op_service_account_token" ] || { echo "TF_VAR_op_service_account_token is empty/unset in op.env" >&2; exit 1; }; printf %s "$$TF_VAR_op_service_account_token" | $(DOCKER) secret create op_service_account_token -'

# No saved plan file: a tfplan would contain the API keys in plaintext.
plan:
	$(OP_SECRET_ENV) $(OP_RUN) $(TF) plan -input=false

# agentgateway.yaml and base-costs.json ship as Swarm configs, so a config change is
# just an apply: Terraform creates a new content-hashed config and rolls the service.
apply:
	$(OP_SECRET_ENV) $(OP_RUN) $(TF) apply -input=false -auto-approve

reload:
	$(DOCKER) service update --force --quiet $(SERVICE)

# Recent tasks with their full error text, newest first.
status:
	$(DOCKER) service ps $(SERVICE) --no-trunc --format '{{.Node}}  {{.CurrentState}}  {{.Error}}' | head -6

# Last 60 lines of agentgateway's own log: startup and config errors appear here.
logs:
	$(DOCKER) service logs --tail 60 $(SERVICE)

# Removes the service, its Swarm configs and secrets, and the state volume (SQLite:
# budgets, MCP session key are deleted). Prompts for "yes".
destroy:
	@echo "WARNING: stops the LLM gateway and deletes its SQLite state volume (budget history)."
	$(OP_SECRET_ENV) $(OP_RUN) $(TF) destroy
