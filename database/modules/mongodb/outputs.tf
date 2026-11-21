# modules/mongodb/outputs.tf

output "service_id" {
  description = "MongoDB docker service ID"
  value       = docker_service.mongodb.id
}

output "service_name" {
  description = "MongoDB docker service name (softcraftjerry)"
  value       = docker_service.mongodb.name
}
