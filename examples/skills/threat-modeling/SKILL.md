---
name: threat-modeling
description: A short STRIDE-based method for finding and ranking security risks in a design or a change, with the report format.
---
# Threat modeling

## 1. Draw the boundaries (in words)
List the actors (users, services, admins), the data stores, and every place data crosses a trust boundary: the internet to the API, a service to the database, a job to a third party.

## 2. Walk STRIDE at each boundary
| Letter | Question |
|---|---|
| Spoofing | Can someone pretend to be another user or service? |
| Tampering | Can data be changed in transit or at rest without detection? |
| Repudiation | Could someone deny an action because nothing records it? |
| Information disclosure | Can data leak through responses, logs, errors or backups? |
| Denial of service | Can one caller exhaust a resource for everyone? |
| Elevation of privilege | Can a user reach an action above their role? |

## 3. Rank
For each risk, give its impact (low/medium/high) and likelihood (low/medium/high). Fix the high/high risks first.

## 4. Report: @output/threat-model.md
1. Scope: what was reviewed (files, documents, versions).
2. Trust boundaries: a short list or table.
3. Risks: a table with these columns: `| # | Risk | STRIDE | Impact | Likelihood | Evidence (file:line) | Fix |`.
4. What was not reviewed, and why.

Keep fixes concrete: "validate `orderId` as a UUID in `api/orders.ts:42` before the query", not "validate input".
