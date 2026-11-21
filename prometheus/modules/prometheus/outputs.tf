# modules/prometheus/outputs.tf

output "service_id" {
  description = "Prometheus docker service ID"
  value       = docker_service.prometheus.id
}

output "service_name" {
  description = "Prometheus docker service name (softcraftbelle); resolves on the monitoring network."
  value       = docker_service.prometheus.name
}
