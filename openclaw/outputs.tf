output "service_id" {
  description = "OpenClaw swarm service ID."
  value       = docker_service.openclaw.id
}

output "service_status" {
  description = "Declared service state (live task state: docker service ps openclaw)."
  value = {
    name     = docker_service.openclaw.name
    image    = docker_service.openclaw.task_spec[0].container_spec[0].image
    replicas = docker_service.openclaw.mode[0].replicated[0].replicas
  }
}

output "gateway_port" {
  description = "Published gateway port."
  value       = var.gateway_port
}

output "nfs_volume_name" {
  description = "NFS-backed data volume name."
  value       = docker_volume.openclaw_data.name
}
