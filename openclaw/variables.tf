variable "gateway_port" {
  description = "Override for gateway.port in openclaw.json. null = use the file (fallback 18789)."
  type        = number
  default     = null
}

variable "gateway_bind" {
  description = "Override for gateway.bind in openclaw.json. null = use the file (fallback lan)."
  type        = string
  default     = null
}

variable "gateway_auth_mode" {
  description = "Override for gateway.auth.mode in openclaw.json. null = use the file (fallback token)."
  type        = string
  default     = null
}

variable "telemetry_enabled" {
  description = "Override for telemetry.enabled in openclaw.json. null = use the file (fallback false)."
  type        = bool
  default     = null
}

variable "gateway_token" {
  description = "Gateway auth token override (TF_VAR_gateway_token from 1Password). If not provided, falls back to gateway.auth.token from openclaw.json."
  type        = string
  default     = null
  sensitive   = true
}

variable "agentgateway_api_key" {
  description = "API key for the agentgateway LLM endpoint (sent as AGENTGATEWAY_API_KEY and as the OPENAI_API_KEY provider gate var). Injected from 1Password."
  type        = string
  sensitive   = true
}

variable "service_name" {
  description = "Swarm service name."
  type        = string
  default     = "softcraftra"
}

variable "image" {
  description = "OpenClaw image. Pin by tag or digest (e.g. coollabsio/openclaw@sha256:...) instead of relying on latest."
  type        = string
  default     = "coollabsio/openclaw:latest"
}

variable "browser_image" {
  description = "Browser sidecar image (mandatory: the openclaw image proxies to http://browser:3000)."
  type        = string
  default     = "coollabsio/openclaw-browser:latest"
}

variable "browser_volume_name" {
  description = "Local docker volume (on target_node) mounted at /config in the browser sidecar (Chromium profile)."
  type        = string
  default     = "openclaw_browser_state"
}

variable "target_node" {
  description = "Swarm node hostname that runs the task and owns the local data volume."
  type        = string
  default     = "softcraftgru"
}

variable "volume_name" {
  description = "Local docker volume (on target_node) mounted at /data."
  type        = string
  default     = "openclaw_state"
}

variable "model" {
  description = "Model id served by the agentgateway provider; also the primary model (agentgateway/<model>)."
  type        = string
  default     = "deepseek-flash"
}

variable "base_url" {
  description = "OpenAI-compatible gateway base URL for the agentgateway provider (models.providers.agentgateway.baseUrl)."
  type        = string
  default     = "https://10.10.2.80:9443/v1"
}

variable "extra_ca_certs_path" {
  description = "Path INSIDE the container to the CA bundle that signs the gateway cert (sets NODE_EXTRA_CA_CERTS), e.g. /data/certs/agentgateway-ca.pem. null = unset."
  type        = string
  default     = null
}

variable "access_host" {
  description = "Hostname used in the access_url output."
  type        = string
  default     = "scarlet"
}

variable "workspace_dir" {
  description = "Agent workspace directory INSIDE the container (agents.defaults.workspace)."
  type        = string
  default     = "/data/workspace"
}

variable "workspace_files" {
  description = "Markdown files from ./workspace mounted read-only into workspace_dir as Swarm configs. Empty set = none."
  type        = set(string)
  default     = ["AGENTS.md", "IDENTITY.md", "SOUL.md", "USER.md"]
}

# Channel tokens referenced by SecretRefs in openclaw.json. Supply via op.env (TF_VAR_*); null = not set.
variable "telegram_bot_token" {
  description = "TELEGRAM_BOT_TOKEN for channels.telegram.botToken. From 1Password."
  type        = string
  default     = null
  sensitive   = true
}

variable "slack_bot_token" {
  description = "SLACK_BOT_TOKEN (xoxb-...) for channels.slack.botToken. From 1Password."
  type        = string
  default     = null
  sensitive   = true
}

variable "slack_app_token" {
  description = "SLACK_APP_TOKEN (xapp-...) for channels.slack.appToken. From 1Password."
  type        = string
  default     = null
  sensitive   = true
}

variable "discord_bot_token" {
  description = "DISCORD_BOT_TOKEN for channels.discord.token. From 1Password."
  type        = string
  default     = null
  sensitive   = true
}
