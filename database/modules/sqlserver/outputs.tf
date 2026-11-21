# modules/sqlserver/outputs.tf

output "service_id" {
  description = "SQL Server docker service ID"
  value       = docker_service.sqlserver.id
}

output "service_name" {
  description = "SQL Server docker service name (softcraftjorge)"
  value       = docker_service.sqlserver.name
}
