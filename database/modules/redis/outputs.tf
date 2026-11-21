# modules/redis/outputs.tf

output "service_id" {
  description = "Redis docker service ID"
  value       = docker_service.redis.id
}

output "service_name" {
  description = "Redis docker service name (softcraftron)"
  value       = docker_service.redis.name
}
