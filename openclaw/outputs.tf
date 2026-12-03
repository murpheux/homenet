output "service_id" {
  description = "OpenClaw swarm service ID."
  value       = docker_service.openclaw.id
}

output "service_status" {
  description = "Declared service state (live task state: docker service ps <service_name>)."
  value = {
    name     = docker_service.openclaw.name
    image    = docker_service.openclaw.task_spec[0].container_spec[0].image
    replicas = docker_service.openclaw.mode[0].replicated[0].replicas
  }
}

output "gateway_port" {
  description = "Published gateway port."
  value       = local.gateway_port
}

output "data_volume_name" {
  description = "Local data volume name (on softcraftgru)."
  value       = var.volume_name
}

output "service_name" {
  description = "Swarm service name (docker service ps/logs <name>)."
  value       = docker_service.openclaw.name
}

output "published_port" {
  description = "Port published on the swarm ingress."
  value       = local.gateway_port
}

output "access_url" {
  description = "Gateway URL (ingress routes from any node)."
  value       = "http://${var.access_host}:${local.gateway_port}"
}

output "placement_node" {
  description = "Node the task is pinned to."
  value       = var.target_node
}
