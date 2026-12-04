# audit

The audit log of Chance: an append-only, per-tenant record of every business event that the other services publish,
with a hash chain that shows any later change. The tenant admin reads it; nobody writes to it except the service
itself, from events.

The template of this service is `tenants`: schema `shared` plus one schema per tenant, migrations at startup, Clean
Architecture enforced by ESLint, Vitest with an 80 % coverage threshold, `APP_ENV=local` as the only in-memory mode.
audit has no outbox and no publisher: it consumes events and publishes none, and it calls no other service.

**Contracts** came before the code and tests hold the code to them: [`contracts/openapi.yaml`](contracts/openapi.yaml)
for the tenant admin's two read-only endpoints, [`contracts/asyncapi.yaml`](contracts/asyncapi.yaml) for the four
streams audit reads and the envelope it accepts, and [`contracts/README.md`](contracts/README.md) for what an entry
holds, why the log is append-only and how to check its hash chain without this service.

## Configuration

| Variable | Meaning |
|---|---|
| `APP_ENV` | `local` allows the in-memory store and no NATS; anything else (default `production`) requires every setting below that has no default |
| `PORT` | Port of the HTTP server, default 8080 |
| `DATABASE_URL`, `DATABASE_POOL_MAX` | The service's own PostgreSQL database (required); pool size 1 to 50, default 5 |
| `NATS_URL` | NATS server with JetStream (required) |
| `AUTH_JWKS_URL`, `AUTH_ISSUER`, `AUTH_AUDIENCE` | Where the token signing keys are, the issuer and the audience (`chance`); required; tokens are always verified |
| `AUTH_ROLES_CLAIM`, `AUTH_TENANT_CLAIM` | Claim paths, default `realm_access.roles` (read for `platform-admin` only) and `organization` (exactly one organization; its group `/tenant-admin` or `/trader` in `organization.<alias>.groups` is the tenant role, token contract v2) |
| `SHUTDOWN_DELAY_MS` | After SIGTERM, how long readiness answers 503 before the server closes; default 5000 (0 locally), at most 15000 |
| `LOG_LEVEL` | `fatal` to `silent`, default `info` |

A production start with a missing or malformed setting stops at once with a message that names every problem (never a
value). In the cluster the Secret `audit-env` holds `DATABASE_URL`; the other settings are in the chart's ConfigMap.

`AUTH_ISSUER` in `helm/values-prod.yaml` is empty on purpose: its value, `https://<public host>/realms/chance`, comes
from the pipeline's public host. A deploy without it stops at start with "AUTH_ISSUER is required" (the Pod restarts
and the deploy rolls back) instead of answering every token with 401.

## Run and test

```bash
npm ci
npm run lint
npm run typecheck
npm test                      # unit and web tests; npm test -- --coverage for the 80 % gate
npm run build && APP_ENV=local npm start
docker build -t audit .
helm lint helm -f helm/values-prod.yaml && helm template audit helm -f helm/values-prod.yaml | kubeconform -strict
```

## Delivery

Pull requests run lint, type check, tests with coverage and the chart checks; a push to `main` also builds the image
once and pushes it to Docker Hub. The steps live in the organization's shared workflow; see
[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). The Helm deploy to the prod namespace, with its smoke
test and automatic rollback, is switched off for now (`deploy: false`).
