# openclaw.json is the source of truth for gateway/telemetry settings. A variable, when
# set, overrides the file value; try() falls back to defaults if a key is missing.
locals {
  config_path = "${path.module}/.openclaw/openclaw.json"
  config      = jsondecode(file(local.config_path))

  gateway_port      = coalesce(var.gateway_port, try(local.config.gateway.port, null), 18789)
  gateway_bind      = coalesce(var.gateway_bind, try(local.config.gateway.bind, null), "lan")
  gateway_auth_mode = coalesce(var.gateway_auth_mode, try(local.config.gateway.auth.mode, null), "token")
  telemetry_enabled = coalesce(var.telemetry_enabled, try(local.config.telemetry.enabled, null), false)

  # Token: TF_VAR_gateway_token (1Password) wins, else the file. Marked sensitive so it is
  # redacted in plan/apply output (it still lands in state).
  gateway_token = sensitive(coalesce(var.gateway_token, try(local.config.gateway.auth.token, null)))
}

# NFS-backed data volume (docker local driver, not a bind mount).
# NOTE: swarm volumes are per-node; the volume is created on the node(s) running the task.
# The export on nfs_server_ip must allow the swarm node's address, and
# ${nfs_base_path}/openclaw must already exist on the share.
resource "docker_volume" "openclaw_data" {
  name   = "openclaw_data_nfs"
  driver = "local"
  driver_opts = {
    type   = "nfs"
    device = "${var.nfs_base_path}/openclaw"
    o      = var.nfs_mount_opts
  }
}

resource "docker_network" "openclaw" {
  name       = "openclaw-net"
  driver     = "overlay"
  attachable = true
}

resource "docker_service" "openclaw" {
  name = "openclaw"

  task_spec {
    container_spec {
      image = "coollabsio/openclaw:latest"

      env = {
        "OPENCLAW_GATEWAY_TOKEN" = local.gateway_token
        "AGENTGATEWAY_API_KEY"   = var.agentgateway_api_key
        "TZ"                     = "America/Edmonton"

        # Non-secret settings mirroring openclaw.json (gateway.*, telemetry.*).
        # The token is deliberately NOT included here; it travels via the env var above.
        "OPENCLAW_CONFIG_JSON" = jsonencode({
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
      }

      mounts {
        target = "/data"
        source = docker_volume.openclaw_data.name
        type   = "volume"
      }

      # Any HTTP response means the gateway is listening (it may answer 401 without a token),
      # so no -f: only connection failures count as unhealthy.
      healthcheck {
        test         = ["CMD-SHELL", "curl -s -o /dev/null --max-time 5 http://localhost:${local.gateway_port}/ || exit 1"]
        interval     = "30s"
        timeout      = "10s"
        retries      = 3
        start_period = "60s"
      }
    }

    # swarm equivalent of "restart: unless-stopped"
    restart_policy {
      condition = "any"
      delay     = "5s"
    }

    networks_advanced {
      name = docker_network.openclaw.name
    }
  }

  mode {
    replicated {
      replicas = 1
    }
  }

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
    failure_action = "rollback"
    order          = "stop-first" # single replica on an NFS volume: never run two at once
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
