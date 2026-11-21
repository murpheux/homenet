# modules/loki/outputs.tf

output "service_id" {
  description = "Loki docker service ID"
  value       = docker_service.loki.id
}

output "service_name" {
  description = "Loki docker service name (softcraftmel); resolves on the monitoring network."
  value       = docker_service.loki.name
}
