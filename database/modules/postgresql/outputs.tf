# modules/postgresql/outputs.tf

output "service_id" {
  description = "PostgreSQL docker service ID"
  value       = docker_service.postgresql.id
}

output "service_name" {
  description = "PostgreSQL docker service name (softcraftmark)"
  value       = docker_service.postgresql.name
}
