# modules/grafana/outputs.tf

output "service_id" {
  description = "Grafana docker service ID"
  value       = docker_service.grafana.id
}

output "service_name" {
  description = "Grafana docker service name (softcraftbob)"
  value       = docker_service.grafana.name
}
