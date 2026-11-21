# modules/mysql/outputs.tf

output "service_id" {
  description = "MySQL docker service ID"
  value       = docker_service.mysql.id
}

output "service_name" {
  description = "MySQL docker service name (softcraftdave)"
  value       = docker_service.mysql.name
}
