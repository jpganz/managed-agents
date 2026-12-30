---
name: c4-modeling
description: C4 levels, how to tell systems from containers, and the model.json format c4_build reads.
---
# C4 modeling

## Levels used here
- **Person**: a human role that uses a system (Customer, Support agent).
- **Software system**: something a team owns and that delivers value on its own (Payments, Customer portal). External systems (a bank API, Salesforce) are systems with `external: true`.
- **Container**: a separately running or deployable thing inside a system: a service, web app, database, queue, scheduled job, storage bucket. A Kubernetes Deployment, a Lambda, an RDS instance or an SQS queue is usually one container.

Don't model classes or modules (that is the component level, out of scope). Don't model shared infrastructure (the cluster, the VPC) unless the requester asked.

## Ids and names
Ids are letters, digits and `_`, starting with a letter, stable and descriptive: `payments`, `payments_api`, `payments_db`. Use the name people use in Confluence as `name`. When two sources name the same thing differently, pick one id and mention the other name in the description.

## model.json (and a dossier's system.json)
```json
{
  "title": "Retail Banking department",
  "people": [{ "id": "customer", "name": "Customer", "description": "Pays bills online", "evidence": [{ "kind": "confluence", "ref": "Payments overview" }] }],
  "systems": [{
    "id": "payments", "name": "Payments", "description": "Executes customer payments", "owner": "Team Falcon", "external": false,
    "evidence": [{ "kind": "confluence", "ref": "https://wiki.example.com/x/Payments+overview", "quote": "Payments executes all outgoing transfers" }],
    "containers": [
      { "id": "payments_api", "name": "Payments API", "technology": "Java 21, Spring Boot", "type": "service", "description": "REST API for payment orders",
        "evidence": [{ "kind": "repo", "ref": "@repos/payments-api/helm/values.yaml:12", "quote": "image: payments-api" }] },
      { "id": "payments_db", "name": "Payments DB", "technology": "PostgreSQL 15", "type": "database", "description": "Orders and their states",
        "evidence": [{ "kind": "repo", "ref": "@repos/payments-api/src/main/resources/application.yml:8", "quote": "url: jdbc:postgresql://payments-db" }] }
    ]
  }],
  "relationships": [
    { "from": "payments_api", "to": "payments_db", "description": "Reads and writes orders", "technology": "JDBC", "confidence": "confirmed",
      "evidence": [{ "kind": "repo", "ref": "@repos/payments-api/src/main/resources/application.yml:8" }] },
    { "from": "payments_api", "to": "fraud_check", "description": "Screens each payment", "technology": "HTTPS", "confidence": "likely",
      "evidence": [{ "kind": "diagram", "ref": "diagrams.md: Payments context diagram, arrow 3" }] }
  ],
  "conflicts": [{ "about": "payments_api -> legacy_ledger", "note": "Drawn in the 2023 diagram, but no URL or client for it in config", "evidence": [{ "kind": "diagram", "ref": "diagrams.md: diagram 1, arrow 5" }] }]
}
```
- `type`: service, web, database, queue, job, storage or other.
- `confidence`: **confirmed** (config or code shows it, or both systems' sources agree), **likely** (one source only, e.g. a diagram), **conflict** (sources disagree; also add an entry to `conflicts`).
- Every person, internal system, container and relationship needs at least one evidence entry; c4_build refuses the model otherwise.
- Evidence `kind`: confluence (page title or link), repo (@source path, with :line), diagram (diagrams.md reference or image path), web, requester (an answer they gave).
- In a dossier, relationships may point at ids of other systems; use the ids from the inventory so the merge lines up.
