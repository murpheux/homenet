# mcp-unified: 1Password token and rotation

- The 1Password service-account token lives in the Swarm secret `op_service_account_token`,
  mounted at `/run/secrets/op_service_account_token`. It is not an env var and not in Terraform state.
- `make secret-create` creates it (value piped from `TF_VAR_op_service_account_token` in `op.env`).
  It FAILS if the secret already exists; it never overwrites.
- Swarm secrets are immutable. To rotate: create a NEW secret under a new name, update the
  `secrets {}` block (`secret_name`, mount `file_name` stays the same) and the Makefile lookup, apply,
  then remove the old secret manually once no service uses it.
- Terraform requires `op_token_secret_id` (the opaque Swarm secret ID). The Makefile fills it from
  `docker secret inspect` on plan/apply/destroy. For any Terraform run outside the Makefile you must set
  `TF_VAR_op_token_secret_id` yourself, otherwise validation fails.
- Swarm does NOT restart an unhealthy task; a failing healthcheck only marks it unhealthy. Dead MCP
  children are therefore respawned by the orchestrator itself (exponential backoff 1s..60s, crash-loop
  guard after repeated failures in 2 minutes). `/health` stays 200 and reports `degraded` with per-MCP
  state/reason/restarts.
