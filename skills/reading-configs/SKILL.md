---
name: reading-configs
description: Where systems, containers and connections show up in repository configuration, and how to cite them.
---
# Reading repository configuration

Search with search_files on @repos/<repo> using file_pattern to narrow. Typical places:

| What | Where to look |
|---|---|
| Containers that run | Kubernetes `Deployment`/`StatefulSet`/`CronJob` (`kind:`), Helm `values.yaml` and `templates/`, `docker-compose.yml` services, `serverless.yml` functions, Terraform `aws_lambda_function`, `aws_ecs_service` |
| Databases, queues, storage | Terraform `aws_db_instance`, `aws_rds_cluster`, `aws_sqs_queue`, `aws_sns_topic`, `aws_s3_bucket`, `azurerm_*`, `google_*`; Helm dependencies (postgresql, redis, kafka) |
| Who talks to whom | env vars and config with URLs or hostnames (`*_URL`, `*_HOST`, `baseUrl`, `jdbc:`, `amqp://`, `kafka bootstrap`), Kafka/SQS topic names (producer vs consumer), API clients (OpenAPI generators, Feign, gRPC stubs), Ingress hosts, service mesh routes |
| Technology | `pom.xml`, `build.gradle`, `package.json`, `go.mod`, `Dockerfile` base image |
| Owner | `CODEOWNERS`, `catalog-info.yaml` (Backstage), Helm chart maintainers |
| APIs offered | `openapi.yaml`/`swagger.json`, `.proto` files, GraphQL schema |

## Citing
Cite the exact file and line: `@repos/payments-api/helm/values.yaml:42`, and quote the line. A hostname in config proves a connection is configured, not that it is used; say "configured" when that's all you know.

## Don't
- Don't treat example or test config (`*.example`, `test/`, `docker-compose.override.yml` for local dev) as production unless nothing else exists; label it.
- Don't copy secrets into any file. If a config value looks like a password or token, refer to its key name only.
