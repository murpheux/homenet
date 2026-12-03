# openclaw.json is the source of truth for gateway/telemetry settings. A variable, when
# set, overrides the file value; try() falls back to defaults if a key is missing.
locals {
  config_path = "${path.module}/.openclaw/openclaw.json"
  config      = jsondecode(file(local.config_path))

  gateway_port      = coalesce(var.gateway_port, try(local.config.gateway.port, null), 18789)
  gateway_bind      = coalesce(var.gateway_bind, try(local.config.gateway.bind, null), "lan")
  gateway_auth_mode = coalesce(var.gateway_auth_mode, try(local.config.gateway.auth.mode, null), "token")
  telemetry_enabled = coalesce(var.telemetry_enabled, try(local.config.telemetry.enabled, null), false)

  # Plaintext gateway secret as supplied (1Password via TF_VAR_gateway_token, else the tracked
  # file fallback). The deployed image rejects any token character outside A-Z a-z 0-9 . _ ~ -
  # (e.g. ! @ * + / =), so we do NOT pass it through. Instead derive a deterministic 64-char
  # lowercase-hex token: same 1Password value -> same token on every apply, and the item stays
  # as-is (no rotation). trimspace() guards against a trailing newline from the secret store.
  # No try() around the hash on purpose: a null plaintext already fails in coalesce() at plan time,
  # and swallowing a hashing error would silently omit OPENCLAW_GATEWAY_TOKEN (unauthenticated gateway).
  # The whole openclaw.json is shipped to the container as the image's base config layer
  # (/app/config/openclaw.json, see docker_config.openclaw_json). Secrets must not travel in a Swarm
  # config (stored in cluster state), so the plaintext gateway.auth.token is stripped (the token
  # arrives via OPENCLAW_GATEWAY_TOKEN, hashed) and the runtime-only meta/wizard blocks are dropped.
  # Channel/provider secrets in the file are SecretRefs (no plaintext) and resolve from env vars.
  config_shipped = {
    for k, v in merge(local.config, {
      gateway = merge(try(local.config.gateway, {}), {
        auth = { for ak, av in try(local.config.gateway.auth, {}) : ak => av if ak != "token" }
      })
    }) : k => v if !contains(["meta", "wizard"], k)
  }

  # Primary model: the file wins (so the deployed default matches openclaw.json); var.model is only
  # the fallback when the file has none.
  primary_model = try(local.config.agents.defaults.model.primary, "agentgateway/${var.model}")

  gateway_token_plain = coalesce(var.gateway_token, try(local.config.gateway.auth.token, null))
  gateway_token       = sensitive(sha256(trimspace(local.gateway_token_plain)))

  # Container-internal nginx port (the image honours PORT; default 8080). 18080 avoids confusion
  # with softcraftchow, which publishes host 8080 on the same node. Unpublished either way.
  internal_http_port = 18080

  # The image's configure.js/entrypoint.sh exit 1 ("No AI provider API key set") unless at
  # least one RECOGNISED provider env var is present (OPENAI_API_KEY, ANTHROPIC_API_KEY,
  # OPENROUTER_API_KEY, ...). AGENTGATEWAY_API_KEY and OPENAI_COMPATIBLE_* are NOT on that
  # allowlist. OPENAI_API_KEY is therefore set to the literal "gate": a non-secret presence
  # marker that exists solely to satisfy the allowlist. It must NOT be a real credential, so
  # nothing can send the gateway key to api.openai.com. The real provider is declared in
  # OPENCLAW_CONFIG_JSON below and reads ${AGENTGATEWAY_API_KEY}, expanded at runtime.
  # NODE_EXTRA_CA_CERTS is added only when a CA path is given.
  env = merge(
    {
      "OPENCLAW_GATEWAY_TOKEN"       = local.gateway_token
      "AGENTGATEWAY_API_KEY"         = var.agentgateway_api_key
      "OPENAI_API_KEY"               = "gate"              # presence marker only, NOT a credential (see above)
      "OPENCLAW_PRIMARY_MODEL"       = local.primary_model # from openclaw.json; pins primary before the image's auto-selection
      "TZ"                           = "America/Edmonton"
      "PORT"                         = tostring(local.internal_http_port) # nginx listen port inside the container
      "NODE_TLS_REJECT_UNAUTHORIZED" = "0"


      # Browser sidecar contract (see docker_service.browser): CDP is proxied on 9223.
      "BROWSER_CDP_URL"         = "http://browser:9223"
      "BROWSER_DEFAULT_PROFILE" = "openclaw"

      # Non-secret settings mirroring openclaw.json (gateway.*, telemetry.*).
      # The token is deliberately NOT included here; it travels via the env var above.
      "OPENCLAW_CONFIG_JSON" = jsonencode({
        models = {
          mode = "merge"
          providers = {
            agentgateway = {
              baseUrl = var.base_url
              api     = "openai-completions"
              apiKey  = "$${AGENTGATEWAY_API_KEY}" # literal ${AGENTGATEWAY_API_KEY}; env-expanded at runtime
              # Full model list from the tracked config so agent fallbacks (e.g. horus) survive.
              models = try(local.config.models.providers.agentgateway.models, [{ id = var.model, name = "DeepSeek Flash" }])
            }
          }
        }
        agents = {
          defaults = {
            model = {
              primary = local.primary_model
            }
          }
        }
        telemetry = {
          enabled = local.telemetry_enabled
        }
        gateway = {
          mode = "local"
          port = local.gateway_port
          bind = local.gateway_bind
          auth = {
            mode = local.gateway_auth_mode
          }
        }
      })
    },
    var.extra_ca_certs_path == null ? {} : { "NODE_EXTRA_CA_CERTS" = var.extra_ca_certs_path },
    # Channel tokens: the file's SecretRefs resolve from these env vars. Set only when provided
    # (TF_VAR_* from op.env), so an unset one is simply absent instead of an empty string.
    { for k, v in {
      "TELEGRAM_BOT_TOKEN" = var.telegram_bot_token
      "SLACK_BOT_TOKEN"    = var.slack_bot_token
      "SLACK_APP_TOKEN"    = var.slack_app_token
      "DISCORD_BOT_TOKEN"  = var.discord_bot_token
    } : k => v if v != null },
  )
}

# OpenClaw data lives in a plain local docker volume on the pinned node (softcraftgru). Swarm
# creates it on that node when the task starts, so no docker_volume resource is needed for it.

# Workspace markdown files (./workspace/*.md) delivered as Swarm configs: read-only files that
# reach whichever node runs the task. Configs are immutable, so the name carries a content hash;
# editing a file creates a new config, repoints the service, then removes the old one.
resource "docker_config" "workspace" {
  for_each = var.workspace_files

  name = "openclaw-ws-${replace(lower(each.value), ".", "-")}-${substr(filesha256("${path.module}/workspace/${each.value}"), 0, 8)}"
  data = base64encode(file("${path.module}/workspace/${each.value}"))

  lifecycle {
    create_before_destroy = true
  }
}

# The repo's .openclaw/openclaw.json (sanitized, see local.config_shipped) as the image's custom
# base config. The image merges it UNDER persisted state and env overrides, so keys already
# persisted in /data/.openclaw/openclaw.json from earlier deploys still win over this file.
resource "docker_config" "openclaw_json" {
  name = "openclaw-json-${substr(sha256(jsonencode(local.config_shipped)), 0, 8)}"
  data = base64encode(jsonencode(local.config_shipped))

  lifecycle {
    create_before_destroy = true
  }
}

resource "docker_network" "openclaw" {
  name       = "openclaw-net"
  driver     = "overlay"
  attachable = true
}

# The service name MUST stay exactly "browser": the image's nginx hardcodes that upstream host,
# so it is deliberately not configurable. The profile volume (var.browser_volume_name) is a plain
# local volume that Swarm creates on target_node when the task starts (like openclaw_state);
# a docker_volume resource would be created on the manager instead.
# Mandatory sidecar: the image's generated nginx config has an unconditional
# `proxy_pass http://browser:3000/` (noVNC) and nginx resolves upstreams at startup, so without
# a service named exactly "browser" on the shared overlay network openclaw exits 1
# ("host not found in upstream"). No depends_on in swarm: tasks restart until `browser` resolves.
resource "docker_service" "browser" {
  name = "browser"

  task_spec {
    container_spec {
      image = var.browser_image

      env = {
        "PUID"       = "1000"
        "PGID"       = "1000"
        "TZ"         = "America/Edmonton"
        "CHROME_CLI" = "--remote-debugging-port=9222"
      }

      mounts {
        target = "/config"
        source = var.browser_volume_name
        type   = "volume"
      }

      # Equivalent of compose `shm_size: 2g`; Chromium needs a large /dev/shm.
      mounts {
        target = "/dev/shm"
        type   = "tmpfs"
        tmpfs_options {
          size_bytes = 2147483648
        }
      }

      healthcheck {
        test     = ["CMD-SHELL", "bash -c ':> /dev/tcp/127.0.0.1/9222' || exit 1"]
        interval = "5s"
        timeout  = "5s"
        retries  = 10
      }
    }

    restart_policy {
      condition = "any"
      delay     = "5s"
    }

    networks_advanced {
      id = docker_network.openclaw.id
    }

    placement {
      constraints = ["node.hostname == ${var.target_node}"]
    }
  }

  mode {
    replicated {
      replicas = 1
    }
  }

  update_config {
    parallelism    = 1
    delay          = "10s"
    failure_action = "pause"
    order          = "stop-first" # single replica on a local volume
  }
}

resource "docker_service" "openclaw" {
  name = var.service_name

  # NOTE: the plan-time token character check was removed on request. The openclaw
  # entrypoint may exit 1 for tokens with characters outside A-Z a-z 0-9 . _ ~ -
  # (e.g. base64 +/=); if the service crash-loops, check `make logs` and the token.

  task_spec {
    container_spec {
      image = var.image

      env = local.env

      mounts {
        target = "/data"
        source = var.volume_name
        type   = "volume"
      }

      configs {
        config_id   = docker_config.openclaw_json.id
        config_name = docker_config.openclaw_json.name
        file_name   = "/app/config/openclaw.json" # image default for OPENCLAW_CUSTOM_CONFIG
        file_uid    = "0"
        file_gid    = "0"
        file_mode   = 292 # 0o444
      }

      # Read-only workspace files (Swarm configs) layered over the /data volume.
      dynamic "configs" {
        for_each = docker_config.workspace
        content {
          config_id   = configs.value.id
          config_name = configs.value.name
          file_name   = "${var.workspace_dir}/${configs.key}"
          file_uid    = "0"
          file_gid    = "0"
          file_mode   = 292 # 0o444: world-readable, not writable
        }
      }

      # Any HTTP response means the gateway is listening (it may answer 401 without a token),
      # so no -f: only connection failures count as unhealthy. First start bootstraps a python
      # venv + linuxbrew into /data, which can take many minutes. A short start_period would let
      # Swarm mark the task unhealthy and restart it mid-bootstrap, hence 15m.
      healthcheck {
        test         = ["CMD-SHELL", "curl -s -o /dev/null --max-time 5 http://localhost:${local.gateway_port}/ || exit 1; curl -sf -o /dev/null --max-time 5 http://localhost:${local.internal_http_port}/browser/ || exit 1"]
        interval     = "60s"
        timeout      = "10s"
        retries      = 3
        start_period = "15m"
      }
    }

    # swarm equivalent of "restart: unless-stopped"
    restart_policy {
      condition = "any"
      delay     = "5s"
    }

    networks_advanced {
      id = docker_network.openclaw.id
    }

    # local volume is per node: keep the task on target_node so data stays put
    placement {
      constraints = ["node.hostname == ${var.target_node}"]
    }
  }

  mode {
    replicated {
      replicas = 1
    }
  }

  # Deploy the browser sidecar first (nginx resolves the `browser` upstream at startup).
  depends_on = [docker_service.browser]

  endpoint_spec {
    ports {
      name           = "gateway"
      target_port    = local.gateway_port
      published_port = local.gateway_port
      protocol       = "tcp"
      publish_mode   = "ingress"
    }
  }

  update_config {
    parallelism    = 1
    delay          = "10s"
    failure_action = "pause" # keep failed tasks and logs inspectable (rollback discards them)
    monitor        = "5m"
    order          = "stop-first" # single replica on a local volume: never run two at once
  }

  # Traefik (future use):
  # labels {
  #   label = "traefik.enable"
  #   value = "true"
  # }
  # labels {
  #   label = "traefik.http.routers.openclaw.rule"
  #   value = "Host(`openclaw.example.lan`)"
  # }
  # labels {
  #   label = "traefik.http.services.openclaw.loadbalancer.server.port"
  #   value = "18789"
  # }
}
