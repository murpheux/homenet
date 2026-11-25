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
  description = "API key for the agentgateway LLM endpoint (AGENTGATEWAY_API_KEY). Injected from 1Password."
  type        = string
  sensitive   = true
}

variable "nfs_server_ip" {
  description = "NFS server address (medusa)."
  type        = string
  default     = "10.10.2.100"
}

variable "nfs_base_path" {
  description = "NFS device prefix for the docker local driver (leading colon, host comes from nfs_mount_opts addr=)."
  type        = string
  default     = ":/System/Volumes/Data/Users/Shared/nfs_share/docker_volumes"
}

variable "nfs_mount_opts" {
  description = "NFS mount options for the docker local volume driver."
  type        = string
  default     = "addr=10.10.2.100,rw,resvport,nolock,soft,v3"
}
