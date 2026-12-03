terraform {
  required_version = ">= 1.15.7"

  cloud {
    organization = "softcraft"

    workspaces {
      name = "homenet-agentgateway"
    }
  }

  required_providers {
    docker = {
      source  = "kreuzwerker/docker"
      version = ">= 4.6.0"
    }
    null = {
      source  = "hashicorp/null"
      version = ">=3.2.0"
    }
  }
}

provider "docker" {
  context = "murpheux-scarlet"
}

# Upstream LLM provider credentials, passed to the container as environment
# variables and expanded by agentgateway in agentgateway.yaml. Supply them at
# apply time, e.g. `op run --env-file=op.env -- terraform apply` (see op.env).
# Defaults are empty so the stack still applies; a model with an empty key only
# fails when it is actually called.
variable "anthropic_api_key" {
  description = "Anthropic API key"
  type        = string
  sensitive   = true
  default     = ""
}

variable "deepseek_api_key" {
  description = "DeepSeek API key"
  type        = string
  sensitive   = true
  default     = ""
}

variable "openai_api_key" {
  description = "OpenAI API key"
  type        = string
  sensitive   = true
  default     = ""
}

variable "openrouter_api_key" {
  description = "OpenRouter API key"
  type        = string
  sensitive   = true
  default     = ""
}

variable "gemini_api_key" {
  description = "Google Gemini API key"
  type        = string
  sensitive   = true
  default     = ""
}

# No defaults: a missing 1Password reference fails at plan instead of breaking requests.
variable "claude_enterprise_api_key" {
  description = "Anthropic enterprise API key (claude-enterprise provider)"
  type        = string
  sensitive   = true
}

variable "lm_studio_api_key" {
  description = "LM Studio API key (llm-studio provider)"
  type        = string
  sensitive   = true
}

variable "strata_api_key" {
  description = "Strata API key (strata provider)"
  type        = string
  sensitive   = true
}

# MCP credentials
variable "session_key" {
  description = "64-hex-character AES-256-GCM key for agentgateway MCP session IDs (openssl rand -hex 32)."
  type        = string
  sensitive   = true
  default     = ""
}

variable "github_pat" {
  description = "GitHub Personal Access Token for GitHub MCP (remote HTTP service)"
  type        = string
  sensitive   = true
  default     = ""
}

variable "terraform_cloud_token" {
  description = "Terraform Cloud API token for Terraform MCP (remote HTTP service)"
  type        = string
  sensitive   = true
  default     = ""
}

# NOT consumed by Terraform any more: the token is a Swarm secret created out-of-band by
# `make secret-create` (piped from TF_VAR_op_service_account_token) so it never lands in state.
# Kept declared so that TF_VAR_op_service_account_token in op.env does not trigger an
# undeclared-variable warning, and for rotation via `make secret-create`.
variable "op_service_account_token" {
  description = "1Password Service Account token for mcp-unified (unused by Terraform; see make secret-create)"
  type        = string
  sensitive   = true
  default     = ""
}

# Opaque Swarm ID of the out-of-band op_service_account_token secret (not the value).
# The docker provider requires secret_id to mount a secret; the Makefile supplies it from
# `docker secret inspect` on plan/apply/destroy.
variable "op_token_secret_id" {
  description = "Swarm secret ID of op_service_account_token (set by the Makefile)"
  type        = string

  validation {
    condition     = length(var.op_token_secret_id) > 0
    error_message = "op_token_secret_id is empty: run `make secret-create` first and use make plan/apply."
  }
}

# azure MCP is currently disabled (orchestrator.js does not start it). Credentials kept so re-enabling is a small revert; unset values are reported by make check-secrets as NOT SET.
variable "azure_devops_org" {
  description = "Azure DevOps organization name (https://dev.azure.com/<org>)"
  type        = string
  sensitive   = true
  default     = ""
}

variable "azure_devops_email" {
  description = "Azure DevOps account email (PAT owner)"
  type        = string
  sensitive   = true
  default     = ""
}

variable "azure_devops_pat" {
  description = "Azure DevOps personal access token"
  type        = string
  sensitive   = true
  default     = ""
}

# GCP MCP (mcp-unified): full service-account JSON, delivered as a Swarm secret file.
# NOTE: state exposure is inherent (docker_secret.data lands in Terraform Cloud state
# either way, as the TLS secret already does); acceptable for a home lab with a narrowly
# scoped, rotated service-account key.
variable "gcp_service_account_json" {
  description = "GCP service-account key JSON for the gcp MCP"
  type        = string
  sensitive   = true
  default     = ""
}

# 1. Config files as Swarm configs, from the repo.
# They used to come from an NFS share mounted at /config. A slow or unreachable NFS
# server blocked container start (task stuck in "Starting", no logs, port refused).
# Configs are content-hashed: a changed file creates a new config and rolls the service.
locals {
  agentgateway_config_files = {
    agentgateway_yaml                   = "${path.module}/agentgateway.yaml"
    base_costs_json                     = "${path.module}/base-costs.json"
    mcp_agent_instructions_index_js     = "${path.module}/mcp-servers/agent-instructions/index.js"
    mcp_agent_instructions_package_json = "${path.module}/mcp-servers/agent-instructions/package.json"
  }
}

resource "docker_config" "agentgateway" {
  for_each = local.agentgateway_config_files

  name = "agentgateway_${each.key}_${substr(filesha256(each.value), 0, 12)}"
  data = filebase64(each.value)

  lifecycle {
    create_before_destroy = true
  }
}

# The old NFS volume definition: forget it without deleting it (a stuck task may still
# hold it). Remove by hand once unused: docker --context=murpheux-scarlet volume rm agentgateway_nfs_volume
removed {
  from = docker_volume.agentgateway_nfs_data

  lifecycle {
    destroy = false
  }
}

# 1b. Node-local volume for the state database.
# SQLite MUST NOT live on the NFS export: the mount uses `nolock` and SQLite's
# WAL/shared-memory files rely on mmap + POSIX locks, which is unsafe over NFS and
# can wedge nfsd. Keep the database on the node's local disk instead. The config
# points at /state/agentgateway.db (see agentgateway.yaml).
resource "docker_volume" "agentgateway_state" {
  name   = "agentgateway_state"
  driver = "local"
}

# Docker creates local volumes owned by root; the service runs as 1000:1000, so
# hand the volume to that uid once with a throwaway container.
resource "null_resource" "agentgateway_state_perms" {
  triggers = {
    volume = docker_volume.agentgateway_state.id
  }

  provisioner "local-exec" {
    command = "docker --context=murpheux-scarlet run --rm -v ${docker_volume.agentgateway_state.name}:/state alpine chown 1000:1000 /state"
  }

  depends_on = [docker_volume.agentgateway_state]
}

# 1c. TLS material and UI credentials as Swarm secrets (encrypted in the Raft log,
# mounted on tmpfs) instead of world-readable files on the NFS share. Sources are the
# git-ignored local copies. Secrets are immutable: the content hash in each name makes
# a changed file create a new secret, and create_before_destroy swaps it in first.
locals {
  agentgateway_secret_files = {
    tls_cert    = "${path.module}/tls/cert.pem"
    tls_key     = "${path.module}/tls/key.pem"
    ui_htpasswd = "${path.module}/ui.htpasswd"
  }
}

resource "docker_secret" "agentgateway" {
  for_each = local.agentgateway_secret_files

  name = "agentgateway_${each.key}_${substr(filesha256(each.value), 0, 12)}"
  data = filebase64(each.value)

  lifecycle {
    create_before_destroy = true
  }
}

# Shared overlay network so agentgateway can reach the remote MCP services by
# Swarm service DNS. Without it, tasks fall back to the default bridge and have
# no VIP or DNS record (agentgateway then fails with "DNS resolution failed").
resource "docker_network" "mcp_net" {
  name   = "mcp-net"
  driver = "overlay"
}

# Dedicated network for mcp-unified: its bridges (:8088-8093, incl. the Docker-daemon
# MCP on :8092) are reachable only by agentgateway, so a compromised mcp-github,
# mcp-terraform or mcp-context7 on mcp-net can no longer POST to them.
resource "docker_network" "mcp_unified_net" {
  name   = "mcp-unified-net"
  driver = "overlay"
}

# 2. Docker Swarm Service for Agentgateway
#
# The LLM API and the built-in UI run in the SAME agentgateway process on port 9443
# (UI at https://<host>:9443/ui), matching the stock docker-compose behaviour but
# over HTTPS. There is no separate UI image, and the `agentgateway`/`agctl`
# binaries have no `ui` subcommand.
resource "docker_service" "agentgateway" {
  name = "softcraftgenia"

  task_spec {
    container_spec {
      # Pinned to digest: tag-only images diff forever (Docker records the resolved digest in state). Bump both together.
      image = "cr.agentgateway.dev/agentgateway:v1.7.0@sha256:60216aafb03d37f94e952ff3d51d2f630a65b10ecaebdc0a864882f92610c45b"

      # User 1000:1000 from original docker-compose
      user = "1000:1000"

      # The image defaults to /config/config.yaml and auto-generates a config when
      # that file is absent. We ship a pre-baked agentgateway.yaml instead, so point
      # the binary at it explicitly.
      args = ["-f", "/config/agentgateway.yaml"]

      # Upstream provider credentials, expanded by agentgateway.yaml.
      env = merge(
        {
          "TZ"                        = "America/Edmonton"
          "ANTHROPIC_API_KEY"         = var.anthropic_api_key
          "DEEPSEEK_API_KEY"          = var.deepseek_api_key
          "OPENAI_API_KEY"            = var.openai_api_key
          "OPENROUTER_API_KEY"        = var.openrouter_api_key
          "GEMINI_API_KEY"            = var.gemini_api_key
          "CLAUDE_ENTERPRISE_API_KEY" = var.claude_enterprise_api_key
          "LM_STUDIO_API_KEY"         = var.lm_studio_api_key
          "STRATA_API_KEY"            = var.strata_api_key
          # GITHUB_PAT feeds mcp.targets.github.policies.backendAuth via $GITHUB_PAT expansion in agentgateway.yaml
          "GITHUB_PAT" = var.github_pat
        },
        # Only set SESSION_KEY when a key is supplied: an empty or malformed
        # value makes the gateway fail to start (Encoder::aes requires 64 hex
        # chars). Unset keeps today's unencrypted-session warning.
        var.session_key == "" ? {} : { "SESSION_KEY" = var.session_key },
      )

      # Read-only config files (paths referenced by agentgateway.yaml and args).
      configs {
        config_id   = docker_config.agentgateway["agentgateway_yaml"].id
        config_name = docker_config.agentgateway["agentgateway_yaml"].name
        file_name   = "/config/agentgateway.yaml"
        file_uid    = "1000"
        file_gid    = "1000"
        file_mode   = 292
      }
      configs {
        config_id   = docker_config.agentgateway["base_costs_json"].id
        config_name = docker_config.agentgateway["base_costs_json"].name
        file_name   = "/config/base-costs.json"
        file_uid    = "1000"
        file_gid    = "1000"
        file_mode   = 292
      }

      # MCP server: agent-instructions
      configs {
        config_id   = docker_config.agentgateway["mcp_agent_instructions_index_js"].id
        config_name = docker_config.agentgateway["mcp_agent_instructions_index_js"].name
        file_name   = "/config/mcp-servers/agent-instructions/index.js"
        file_uid    = "1000"
        file_gid    = "1000"
        file_mode   = 493 # 755 in octal (executable)
      }
      configs {
        config_id   = docker_config.agentgateway["mcp_agent_instructions_package_json"].id
        config_name = docker_config.agentgateway["mcp_agent_instructions_package_json"].name
        file_name   = "/config/mcp-servers/agent-instructions/package.json"
        file_uid    = "1000"
        file_gid    = "1000"
        file_mode   = 292
      }

      # Node-local state volume for the SQLite database (never NFS).
      mounts {
        target = "/state"
        source = docker_volume.agentgateway_state.name
        type   = "volume"
      }

      # Referenced by agentgateway.yaml. file_mode is decimal: 292 = 0444, 256 = 0400.
      secrets {
        secret_id   = docker_secret.agentgateway["tls_cert"].id
        secret_name = docker_secret.agentgateway["tls_cert"].name
        file_name   = "/run/secrets/agentgateway-tls-cert.pem"
        file_uid    = "1000"
        file_gid    = "1000"
        file_mode   = 292
      }
      secrets {
        secret_id   = docker_secret.agentgateway["tls_key"].id
        secret_name = docker_secret.agentgateway["tls_key"].name
        file_name   = "/run/secrets/agentgateway-tls-key.pem"
        file_uid    = "1000"
        file_gid    = "1000"
        file_mode   = 256
      }
      secrets {
        secret_id   = docker_secret.agentgateway["ui_htpasswd"].id
        secret_name = docker_secret.agentgateway["ui_htpasswd"].name
        file_name   = "/run/secrets/agentgateway-ui.htpasswd"
        file_uid    = "1000"
        file_gid    = "1000"
        file_mode   = 256
      }
    }

    # Wait between restarts instead of a tight crash loop (delay 0s restarted instantly).
    restart_policy {
      condition = "any"
      delay     = "10s"
      window    = "1m"
    }

    # The upstream image's Chainguard glibc runtime requires the x86-64-v2
    # microarchitecture (SSE4.2 + POPCNT). softcraftgru is a Core 2 Duo P8800 which
    # lacks these and aborts with "Fatal glibc error: CPU does not support x86-64-v2"
    # (exit 127). Pin the workload to softcraftscarlet (Haswell / x86-64-v3 capable).
    placement {
      constraints = ["node.hostname == softcraftscarlet"]
    }

    # mcp-net: mcp-github/mcp-terraform/mcp-context7. mcp-unified-net: mcp-unified.
    networks_advanced {
      id = docker_network.mcp_net.id
    }
    networks_advanced {
      id = docker_network.mcp_unified_net.id
    }
    # ratelimit-net: remote rate limit service (gRPC :8081).
    networks_advanced {
      id = docker_network.ratelimit_net.id
    }
  }

  mode {
    replicated {
      replicas = 1
    }
  }

  lifecycle {
    ignore_changes = [task_spec[0].placement[0].platforms]
  }

  endpoint_spec {
    ports {
      name           = "gateway-9443"
      target_port    = 9443
      published_port = 9443
      publish_mode   = "ingress"
    }

    # Plain HTTP ingress; the gateway 301-redirects it to HTTPS on 9443. The container
    # runs as uid 1000, so it listens on 8080 internally. Published as 8082, not 80
    # (openclaw's Traefik) or 8081 (tomcat health): ingress ports are cluster-wide.
    ports {
      name           = "http-8082"
      target_port    = 8080
      published_port = 8082
      publish_mode   = "ingress"
    }
  }

  depends_on = [null_resource.agentgateway_state_perms]
}

# ============================================================================
# 2b. Remote rate limit (Phase 2): envoyproxy/ratelimit + Valkey
# ============================================================================
# Both networks are internal: no published ports. The gateway reaches only the
# ratelimit service (ratelimit-net); only ratelimit reaches Valkey (ratelimit-redis-net).
resource "docker_network" "ratelimit_net" {
  name     = "ratelimit-net"
  driver   = "overlay"
  internal = true
}

resource "docker_network" "ratelimit_redis_net" {
  name     = "ratelimit-redis-net"
  driver   = "overlay"
  internal = true
}

# Content-hashed like agentgateway_yaml: a changed file creates a new config and rolls the service.
resource "docker_config" "ratelimit_config_yaml" {
  name = "ratelimit_config_yaml_${substr(filesha256("${path.module}/ratelimit/config.yaml"), 0, 12)}"
  data = filebase64("${path.module}/ratelimit/config.yaml")

  lifecycle {
    create_before_destroy = true
  }
}

# Valkey (Redis-compatible), ephemeral 64MB cache: counters may be lost on restart.
resource "docker_service" "ratelimit_redis" {
  name = "ratelimit-redis"

  task_spec {
    container_spec {
      # TODO: pin by digest (image = "valkey/valkey:8-alpine@sha256:<digest>"); tag-only images diff forever.
      image = "valkey/valkey:8-alpine"
      args  = ["--save", "", "--appendonly", "no", "--maxmemory", "64mb", "--maxmemory-policy", "volatile-lru"]

      healthcheck {
        test     = ["CMD", "valkey-cli", "ping"]
        interval = "10s"
        timeout  = "3s"
        retries  = 3
      }
    }

    restart_policy {
      condition = "any"
      delay     = "10s"
      window    = "1m"
    }

    placement {
      constraints = ["node.hostname == softcraftscarlet"]
    }

    networks_advanced {
      id = docker_network.ratelimit_redis_net.id
    }
  }

  mode {
    replicated {
      replicas = 1
    }
  }

  lifecycle {
    ignore_changes = [task_spec[0].placement[0].platforms]
  }
}

resource "docker_service" "ratelimit" {
  name = "ratelimit"

  task_spec {
    container_spec {
      # TODO: pin by digest (image = "envoyproxy/ratelimit:master@sha256:<digest>"); tag-only images diff forever.
      image   = "envoyproxy/ratelimit:master"
      command = ["/bin/ratelimit"]

      env = {
        "USE_STATSD"             = "false"
        "LOG_FORMAT"             = "json"
        "REDIS_SOCKET_TYPE"      = "tcp"
        "REDIS_URL"              = "ratelimit-redis:6379"
        "RUNTIME_ROOT"           = "/data"
        "RUNTIME_SUBDIRECTORY"   = "ratelimit"
        "RUNTIME_WATCH_ROOT"     = "false"
        "RUNTIME_IGNOREDOTFILES" = "true"
      }

      # file_mode is decimal: 292 = 0444.
      configs {
        config_id   = docker_config.ratelimit_config_yaml.id
        config_name = docker_config.ratelimit_config_yaml.name
        file_name   = "/data/ratelimit/config/config.yaml"
        file_mode   = 292
      }

      healthcheck {
        test     = ["CMD", "curl", "-f", "http://localhost:8080/healthcheck"]
        interval = "10s"
        timeout  = "3s"
        retries  = 3
      }
    }

    restart_policy {
      condition = "any"
      delay     = "10s"
      window    = "1m"
    }

    placement {
      constraints = ["node.hostname == softcraftscarlet"]
    }

    networks_advanced {
      id = docker_network.ratelimit_net.id
    }
    networks_advanced {
      id = docker_network.ratelimit_redis_net.id
    }
  }

  mode {
    replicated {
      replicas = 1
    }
  }

  # DNS round-robin: no VIP, so a missing task fails fast instead of black-holing.
  endpoint_spec {
    mode = "dnsrr"
  }

  lifecycle {
    ignore_changes = [task_spec[0].placement[0].platforms]
  }
}

# ============================================================================
# 3. Remote HTTP MCP Services (Option B: separate Swarm services)
# ============================================================================
# agentgateway v1.7.0 supports remote MCPs via streamable HTTP.
# Rather than running MCPs as subprocesses (stdio) in the agentgateway container
# (which fails due to missing binaries), we deploy them as separate services
# and agentgateway connects to them via hostname:port on the mcp-net overlay.

# 3a. GitHub MCP Service
# Provides tools for GitHub operations (search repos, create issues, etc.)
# Auth is injected by agentgateway as a Bearer header from var.github_pat via
# backendAuth in agentgateway.yaml; this service itself needs no token.
#
# Note: No ports are published. MCP is accessed internally via the mcp-net overlay.
# agentgateway connects to mcp-github:8082 (service DNS), path /mcp.
resource "docker_service" "mcp_github" {
  name = "mcp-github"

  task_spec {
    networks_advanced {
      id = docker_network.mcp_net.id
    }

    container_spec {
      image = "murpheux/github-mcp-server:latest@sha256:7e0268c1fb3aee90d7c5aa1d84b38da1b3df35bb9e9ac19f433b3736ec01c853"

      # GitHub MCP runs as stdio by default; we need HTTP/Streamable mode
      # Command: github-mcp-server http
      # Listens on 8082, serves /mcp (streamable HTTP)
      args = ["http"]

      env = {
        "TZ" = "America/Edmonton"
      }
    }

    restart_policy {
      condition = "any"
      delay     = "10s"
      window    = "1m"
    }

    placement {
      constraints = ["node.hostname == softcraftscarlet"]
    }
  }

  mode {
    replicated {
      replicas = 1
    }
  }

  lifecycle {
    ignore_changes = [task_spec[0].placement[0].platforms]
  }
}

# 3b. Terraform MCP Service
# Provides tools for Terraform operations (plan, apply, state inspection, etc.)
# Requires TERRAFORM_CLOUD_TOKEN for Terraform Cloud/Enterprise access.
#
# Note: No ports are published. MCP is accessed internally via the mcp-net overlay.
# agentgateway connects to mcp-terraform:8080 (service DNS), path /mcp.
resource "docker_service" "mcp_terraform" {
  name = "mcp-terraform"

  task_spec {
    networks_advanced {
      id = docker_network.mcp_net.id
    }

    container_spec {
      image = "murpheux/terraform-mcp-server:latest@sha256:e93ef7f06c19ae50bece4fd0bce112123166176b99287eaabe754f6005ca88ca"

      # Terraform MCP supports 'streamable-http' transport
      # Command: terraform-mcp-server streamable-http --transport-port 8080 --transport-host 0.0.0.0
      # --transport-host 0.0.0.0 is required: the default is 127.0.0.1 (loopback),
      # which is unreachable from other containers across mcp-net.
      args = ["streamable-http", "--transport-port", "8080", "--transport-host", "0.0.0.0"]

      env = {
        "TZ"                    = "America/Edmonton"
        "TERRAFORM_CLOUD_TOKEN" = var.terraform_cloud_token
      }
    }

    restart_policy {
      condition = "any"
      delay     = "10s"
      window    = "1m"
    }

    placement {
      constraints = ["node.hostname == softcraftscarlet"]
    }
  }

  mode {
    replicated {
      replicas = 1
    }
  }

  lifecycle {
    ignore_changes = [task_spec[0].placement[0].platforms]
  }
}

# 3c. Context7 MCP Service
# Serves Context7 library documentation over streamable HTTP (/mcp). No API key.
#
# Note: No ports are published. MCP is accessed internally via the mcp-net overlay.
# agentgateway connects to mcp-context7:8080 (service DNS).
resource "docker_service" "mcp_context7" {
  name = "mcp-context7"

  task_spec {
    container_spec {
      # Official context7-http image from GitHub Container Registry
      image = "ghcr.io/lrstanley/context7-http:latest@sha256:0ae6fa6982c3b626dd9fc4d263386e05ba66c5f6b0923e89c92cb9456e509614"

      # The image ships CMD ["/app/context7-http"] and no entrypoint. Swarm `args`
      # replace CMD, so the binary must be named explicitly or runc tries to exec
      # "--bind-addr" (exit 127). Upstream only serves /mcp (streamable HTTP).
      command = ["/app/context7-http"]
      args    = ["--bind-addr", "0.0.0.0:8080"]

      env = {
        "TZ" = "America/Edmonton"
      }
    }

    networks_advanced {
      id = docker_network.mcp_net.id
    }

    restart_policy {
      condition = "any"
      delay     = "10s"
      window    = "1m"
    }

    placement {
      constraints = ["node.hostname == softcraftscarlet"]
    }
  }

  mode {
    replicated {
      replicas = 1
    }
  }

  lifecycle {
    ignore_changes = [task_spec[0].placement[0].platforms]
  }
}

# Workspace for the filesystem MCP (/workspace in mcp-unified): a node-local volume on
# scarlet. Task placement is pinned to node.hostname == softcraftscarlet, so the volume
# is created on the node that runs the task; data lives at
# /var/lib/docker/volumes/mcp-unified_agentfiles/_data on that host. It is not synced
# from anywhere. NFS is deliberately not used: an unreachable share previously blocked
# task start. The volume is lost if the node's Docker state is pruned, so it holds
# scratch/agent output, not primary copies.
resource "docker_volume" "mcp_unified_agentfiles" {
  name   = "mcp-unified_agentfiles"
  driver = "local"
}

# The old empty local volume: forget it without deleting it.
removed {
  from = docker_volume.mcp_unified_workspace

  lifecycle {
    destroy = false
  }
}

# GCP service-account key as a Swarm secret, only when supplied. Secrets are immutable:
# the content hash in the name makes a changed key create a new secret first.
# NOTE: key material ends up in Terraform Cloud state (see var.gcp_service_account_json).
resource "docker_secret" "mcp_unified_gcp_sa" {
  count = nonsensitive(var.gcp_service_account_json != "") ? 1 : 0

  name = "agentgateway_gcp_sa_${substr(sha256(var.gcp_service_account_json), 0, 12)}"
  data = base64encode(var.gcp_service_account_json)

  lifecycle {
    create_before_destroy = true
  }
}

# 3d. mcp-unified Service
# Runs 6 MCPs (filesystem, drawio, awsdocs, onepassword, docker, gcp; azure is disabled)
# as stdio subprocesses spawned and supervised directly by orchestrator.js (no pm2),
# exposed via HTTP bridges on ports 8088-8093; aggregated /health on 8080.
#
# No ports are published to Swarm ingress; MCPs are accessed internally via the dedicated
# mcp-unified-net overlay, shared only with agentgateway (not mcp-net).
# agentgateway connects to mcp-unified:8088 ... mcp-unified:8093 (service DNS).
#
# The container requires OP_SERVICE_ACCOUNT_TOKEN for 1Password MCP authentication.
resource "docker_service" "mcp_unified" {
  name = "mcp-unified"

  task_spec {
    networks_advanced {
      id = docker_network.mcp_unified_net.id
    }

    container_spec {
      # Pinned to digest: tag-only images diff forever (Docker records the resolved digest in state). Bump both together.
      image = "murpheux/mcp-unified:1.2.7@sha256:7dbd11e94bae7403dec062173d55d64f520a8117abd4840c1163fcfb37519d95"

      healthcheck {
        test         = ["CMD", "curl", "-fsS", "http://localhost:8080/health"]
        interval     = "30s"
        timeout      = "10s"
        retries      = 3
        start_period = "1m30s"
      }

      mounts {
        target = "/workspace"
        source = docker_volume.mcp_unified_agentfiles.name
        type   = "volume"
      }

      # 1Password service-account token: out-of-band Swarm secret (see make secret-create),
      # referenced by ID only. Terraform never sees the value.
      secrets {
        secret_id   = var.op_token_secret_id
        secret_name = "op_service_account_token"
        file_name   = "/run/secrets/op_service_account_token"
      }

      # SECURITY: the host Docker socket, read-write, for the docker MCP. scarlet is the
      # Swarm MANAGER, so this socket is root on all 3 nodes: whoever can drive it can
      # start privileged containers anywhere in the cluster, read every service's env
      # and mount any Swarm secret (API keys, TLS key, the 1Password token). Anything
      # that can reach :8092 or run code in this container owns the cluster. Mitigations:
      # packages pinned and baked at build time (no runtime npm/PyPI), per-child env
      # allowlist, payload logging off, and a dedicated mcp-unified-net so only
      # agentgateway can reach the bridges. Do not widen access to this service.
      mounts {
        target = "/var/run/docker.sock"
        source = "/var/run/docker.sock"
        type   = "bind"
      }

      # GCP service-account key (only when var.gcp_service_account_json is set).
      dynamic "secrets" {
        for_each = docker_secret.mcp_unified_gcp_sa
        content {
          secret_id   = secrets.value.id
          secret_name = secrets.value.name
          file_name   = "/run/secrets/gcp-mcp-sa.json"
          file_uid    = "0"
          file_gid    = "0"
          file_mode   = 256 # 0400 (decimal); container runs as root
        }
      }

      # Start the orchestrator that spawns all 6 MCPs and bridges them to HTTP
      # Use full path since Swarm doesn't inherit WORKDIR from Dockerfile
      command = ["node"]
      args    = ["/app/orchestrator.js"]

      # Credentials below are passed to the container only; orchestrator.js hands each
      # child just its own variable(s) (per-child env allowlist). The 1Password service
      # account token reaches only `onepassword-mcp-server@0.5.4` (onepassword MCP).
      env = merge(
        {
          "TZ"       = "America/Edmonton"
          "NODE_ENV" = "production"
          # DEBUG is deliberately unset: "mcp-unified:*" logged JSON-RPC payloads (secrets).
          # To get diagnostics back, the orchestrator must first support a namespace that
          # excludes data (e.g. mcp-unified:meta); only then set DEBUG to that.
          "MCP_WORKSPACE_DIR" = "/workspace"
          "DOCKER_HOST"       = "unix:///var/run/docker.sock"
        },
        # --- azure MCP: DISABLED (user has an Azure DevOps account issue; re-enable later) ---
        # Uncomment this block and the `azure` target in agentgateway.yaml plus the
        # `id: 'azure'` entry in orchestrator.js to turn it back on. Credentials come from
        # var.azure_devops_org/_email/_pat.
        # (var.azure_devops_org == "" || var.azure_devops_email == "" || var.azure_devops_pat == "") ? {} : {
        #   "AZURE_DEVOPS_ORG"   = var.azure_devops_org
        #   "AZURE_DEVOPS_EMAIL" = var.azure_devops_email
        #   "AZURE_DEVOPS_PAT"   = var.azure_devops_pat
        # },
        # GCP MCP: only when the secret file exists.
        var.gcp_service_account_json == "" ? {} : { "GOOGLE_APPLICATION_CREDENTIALS" = "/run/secrets/gcp-mcp-sa.json" },
        # OP_SERVICE_ACCOUNT_TOKEN is deliberately NOT in this env block (nor in state): it is a
        # Swarm secret created out-of-band (`make secret-create`) and mounted at
        # /run/secrets/op_service_account_token; orchestrator.js reads it from that file.
        # NOTE: ENABLED_TOOLGROUPS / DANGEROUSLY_SKIP_ELICITATIONS are deliberately NOT set
        # here: they are hard-coded in orchestrator.js (readonly / skip) so a stray env var
        # cannot widen the surface (an unrecognised tool-group value enables everything).
        # The headless bridge has no elicitation channel; the service account's own vault
        # permissions are the actual boundary. Scope it to a read-only vault.
      )
    }

    restart_policy {
      condition = "any"
      delay     = "10s"
      window    = "1m"
    }

    placement {
      constraints = ["node.hostname == softcraftscarlet"]
    }
  }

  mode {
    replicated {
      replicas = 1
    }
  }

  lifecycle {
    ignore_changes = [task_spec[0].placement[0].platforms]
  }
}
