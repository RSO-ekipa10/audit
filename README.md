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

## API

| Endpoint | Who | What |
|---|---|---|
| `GET /v1/audit` | tenant admin | The entries of the caller's tenant, newest first. Filters: `type` (the exact event type; repeat it or separate several with commas), `from` and `to` (ISO 8601 with a zone, on `occurredAt`), `correlationId`, `actor`, `subject`. Pages of `limit` entries (1 to 500, default 50), continued with `cursor` |
| `GET /v1/audit/verify` | tenant admin | Recomputes the hash chain of the caller's tenant: `{valid, entries, brokenAtSeq, next}`. A long log goes piece by piece: `next` has the `after` and `hash` to go on with, and is null at the end |
| `GET /health/startup`, `/health/ready`, `/health/live` | anyone | Kubernetes probes; ready pings the service's own database, and is 503 while the broker refuses a consumer of a version that has not read yet |

The tenant is the one in the verified token (claim `organization`); nothing in a request can name another. A missing or
wrong token is 401, any role but `tenant-admin` 403. Errors are RFC 9457 problem details, and every answer carries
`X-Correlation-Id`, the caller's or a new one. No route writes: `DELETE /v1/audit` is a 404.

A log only grows, and the gateway waits 30 s for an answer, so one verification checks at most `VERIFY_MAX_ENTRIES`
entries (100 000, some 5 s of processor time) and says where to go on. The next one starts behind an entry that has to be
in the log with the hash the piece before gave, so the pieces together prove as much as one run would. A caller who hangs
up ends the check. A verification reads the log one page per transaction. A process runs two of them at a time, at most
one per tenant, so one tenant's admin cannot take every place; a check over either limit is answered `503 verify_busy`
with `Retry-After: 5`.

## What an entry is

A row of `audit_entries` in the tenant's own schema: `seq` (1, 2, 3 ... per tenant, no gaps), `event_id` (unique),
`event_type`, `source`, `subject` (the event's main id: `marketId`, `depositId`, `withdrawalId`, `userId` or the
tenant id, the first present), `actor` (who did it: `actorId`, `changedBy`, `closedBy`, `resolvedBy`, `userId` or
`adminId` of the data, the first present, or `creatorId` when a market was opened or funded; else null), `occurred_at`
(the CloudEvent time), `recorded_at`, `correlation_id`, `causation_id`, `payload` (the data as received), `prev_hash` and
`hash`.

Users appear as ids only, without a name or an e-mail address: who an id belongs to is known in Keycloak alone, and an
account deleted there leaves an id that says nothing. Three texts that people write do get into the log, and nobody can
take them out again: the question of a market, the name of an organization and the reason of a suspension. They are no
place for personal data.

- **Append-only.** A trigger refuses UPDATE, DELETE and TRUNCATE on `audit_entries`, and no code path changes or removes
  an entry. The log is never purged; only the ids of long-handled events are (see [Events](#events)).
- **Hash chain.** `hash` is SHA-256 over the previous entry's hash (32 zero bytes before `seq` 1) and the canonical text
  of the entry's other fields (sorted keys, no whitespace, UTF-8), so a changed or removed entry breaks the chain at
  that entry. [`contracts/README.md`](contracts/README.md) has the exact rule, a worked example and a checker in Python.
- **No gaps in `seq`.** An append takes a PostgreSQL advisory lock for its tenant, reads the end of the chain and inserts
  the next entry in one transaction, so concurrent appends to a tenant line up one after the other.

## Events

One durable consumer per stream reads `TENANTS`, `PAYMENTS`, `MARKETS` and `TRADING` (subjects `chance.<service>.>`;
consumers `audit-tenants`, `audit-payments`, `audit-markets`, `audit-trading`) and records every event that has a valid
CloudEvents envelope (`id`, `type`, `source`, `tenantid`), whatever its type. The entry and its inbox row
(`shared.inbox`) commit together and the message is acknowledged after that, so a redelivery changes nothing. A message
that is no valid envelope is terminated and logged without its body. A stream that does not exist yet is logged and
tried again while the service starts and serves the log.

`TenantCreated` on `TENANTS` creates the tenant's schema in the consumer's transaction and is its first entry; on any
other stream it is an ordinary event, so no publisher but tenants can make audit open a log. An event of a tenant
without a schema is negatively acknowledged with a growing wait (1, 2, 4 ... 30 s) and comes again after its
`TenantCreated`; until then the API answers `503 tenant_not_ready` with `Retry-After: 5`. After twenty tries the wait
grows on to ten minutes: the broker hands out what comes again before what is new, so tens of thousands of waiting events
of one tenant would otherwise hold up everybody's.

During an update it may be the version before that opens the log, with the migrations it knows, so all schemas are looked
through again 30 s, 2 min and 10 min after the start (`src/adapters/postgres/schema-recheck.ts`). A registered tenant whose
schema is gone gets no new one, not from its `TenantCreated` either should that come again: an empty log verifies as valid,
and the loss would never show. An error in the service's log names the schema to restore, and the tenant's events wait on
the broker.

Two Pods may run. They share the four consumers: the broker hands each message to one of them, and to the other when the
first is gone or silent for a minute. The inbox and the unique event id keep every event to one entry, also when both
Pods have it in hand, and the advisory lock lines up a tenant's appends, so its chain stays one line.

`seq` is the order in which audit recorded the events, not always the one they were published in. Each stream has a
consumer of its own, an event may have to wait for its tenant's log, and with two Pods neighbours in one stream may change
places. `occurred_at` keeps each event's own time.

The inbox forgets an event a day after its stream has: once an hour the rows older than `STREAM_MAX_AGE_DAYS` plus a day
are deleted (`src/adapters/inbox-purge.ts`), in batches. Sooner would be wrong, since a durable consumer that has to be
made again starts at the stream's first message. Even then no entry would be written twice: the log's own unique event
id refuses it, for as long as the log exists.

## When something fails

audit calls no other service, so what can fail under it is the identity provider, which it asks for the signing keys
only, the broker, and its own database.

- **Identity provider.** The keys are fetched with the first token, again after 10 minutes and for a key id the set
  lacks, 3 s at most each time (`src/web/signing-keys.ts`). Keys at hand answer at once, also while they are fetched
  again, and when that fails they stand in for up to an hour after they were fetched, with one new attempt every 10 s. So
  an outage shows only after that hour, on a Pod that never had the keys, or for a token with a new key id. The answer
  is then `503 identity_provider_unavailable` with `Retry-After: 5` and not a 401, since the token may well be fine.
- **Broker.** The log stays readable. The consumers try again after 2, 4 ... 30 s, and the broker keeps their position,
  so the events published meanwhile are recorded once it is back. A Pod that stops finishes the event in hand and gives
  the others it had fetched back, for the next Pod; a broker that hangs cannot hold it up.
- **Recording an event.** A failure gives the message back to the broker, which delivers it again after 1, 2, 4 ... 30 s,
  later every ten minutes, for as long as its stream keeps it (30 days). Nobody waits for one: the publishers never call
  audit. After a long outage the last of the waiting events is therefore recorded up to ten minutes later. An event that
  still fails after about an hour calls a person, and again every hour, since it would be lost in the end.
- **Database.** A request fails with `503 database_unavailable` and `Retry-After: 5` when there is no connection within
  3 s (the database is down, starting or its pool is full) or a statement takes longer than
  `DATABASE_STATEMENT_TIMEOUT_MS`. The server ends the statement; when it says nothing at all (it hangs, or the network
  is gone), the service gives up a second later and closes the connection. PostgreSQL also ends a transaction nobody goes
  on with, after twice that time and at least 10 s, so nothing keeps a connection from the others. Two things may take
  longer: the migrations at start have a connection of their own without limits (only for a table that is in use a file
  waits no longer than 2 s, and the start tries again), and each statement that makes a new tenant's schema gets 30 s,
  as it may have to wait for another Pod's migrations. A verification needs no exception, since each of its statements
  reads 500 entries.
- **Too much at once.** With `MAX_REQUESTS_IN_FLIGHT` requests in progress, or an event loop that lags more than
  `MAX_EVENT_LOOP_DELAY_MS`, a request is refused at once with `503 overloaded` and `Retry-After: 2`, before its token is
  checked (`src/web/load-shedding.ts`). One that is still sending its body does not count, so nobody can hold a place
  without asking for something. The probes are never refused: a Pod restarted for being busy only gets busier.
  One organization gets at most `MAX_REQUESTS_IN_FLIGHT_PER_TENANT` of these places, by default half; its next request is
  answered `429 tenant_busy`, so a busy organization slows down alone.
  The limit of verifications (see [API](#api)) keeps the most expensive request from using up the rest.
- **What a person has to look at.** `needsPerson: true` stands in the error line of a message that was dropped, since it is
  no event, of an organization whose schema is gone, and of an event that has failed for an hour. Such a line may come only
  once, so one is enough for an alert.

## Layout

| Path | What is there |
|---|---|
| `src/domain/` | The rules, free of any framework: reading the envelope (`envelope.ts`), making an entry of an event (`audit-entry.ts`), the canonical text and the hash chain (`json.ts`, `hash-chain.ts`), the four streams (`streams.ts`) |
| `src/usecases/` | The ports (`ports.ts`) and what the service does through them: record an event (`record-event.ts`), list entries (`list-entries.ts`), verify the chain (`verify-chain.ts`) |
| `src/adapters/postgres/` | The migration runner, the store with its repositories, and `tenant-scope.ts`, the one function that picks a tenant's schema |
| `src/adapters/memory/` | A store in memory that behaves like the PostgreSQL one, for `APP_ENV=local` and the unit tests |
| `src/adapters/nats/`, `src/adapters/events/` | The durable consumers, and what becomes of a delivery: acknowledged, sent again after a wait, or terminated |
| `src/adapters/inbox-purge.ts` | The hourly deletion of old inbox rows |
| `src/adapters/config/` | The mounted file with the log level, followed while the service runs |
| `src/adapters/metrics/` | The request metrics: the registry, the hook that counts every answer and the listener of `GET /metrics` |
| `src/adapters/tracing/` | The spans of requests, events, statements and fetches, and where they are sent |
| `src/web/` | The Fastify application: the token check (`auth.ts`, `signing-keys.ts`), the limit at the door (`load-shedding.ts`), problem details, the probes and the two audit routes |
| `src/main.ts` | Wires it together: configuration, adapters, use cases, web application, graceful shutdown |
| `migrations/shared`, `migrations/tenant` | Versioned SQL, applied at start under an advisory lock: once to the shared schema, and to every tenant's schema, whose failures hold up no other |
| `contracts/` | OpenAPI, AsyncAPI and the page that explains the log |
| `helm/`, `Dockerfile`, `compose.yaml`, `.github/` | The chart (ConfigMap, Deployment, Service, optional NetworkPolicy and ScaledObject, smoke test), the image, the local run and the pipeline's caller |
| `scripts/e2e-local.mjs` | The end-to-end run against a started service (see "Run and test") |
| `tests/` | Unit, web, contract and chart tests; `tests/integration` needs Docker for PostgreSQL 18 and NATS |

## Configuration

| Variable | Meaning |
|---|---|
| `SECRETS_DIR` | A directory whose files are settings, one per key; the chart sets it for `DATABASE_URL` (see below) |
| `APP_ENV` | `local` allows the in-memory store and no NATS; anything else (default `production`) requires every setting below that has no default |
| `PORT` | Port of the HTTP server, default 8080 |
| `METRICS_PORT` | Port of the listener that serves `GET /metrics`, default 9464 (1 to 65535); never the same as `PORT` (see "Metrics") |
| `DATABASE_URL`, `DATABASE_POOL_MAX` | The service's own PostgreSQL database (required); pool size 1 to 50, default 5 |
| `DATABASE_STATEMENT_TIMEOUT_MS` | The longest one statement may take, waits for a lock included; default 5000 (100 to 60000) |
| `MAX_REQUESTS_IN_FLIGHT_PER_TENANT` | How many of `MAX_REQUESTS_IN_FLIGHT` one organization may have in progress before it gets `429 tenant_busy`, default half (1 to `MAX_REQUESTS_IN_FLIGHT`) |
| `MAX_REQUESTS_IN_FLIGHT`, `MAX_EVENT_LOOP_DELAY_MS` | When requests are refused with `503 overloaded`: this many in progress, default 100 (1 to 10000), or a mean event-loop delay of the last second above this, default 500 (20 to 10000) |
| `NATS_URL` | NATS server with JetStream (required) |
| `VERIFY_MAX_ENTRIES` | The most entries that one request to `/v1/audit/verify` checks, default 100000 (500 to 1000000); it has to be done well within the gateway's 30 s |
| `STREAM_MAX_AGE_DAYS` | How long the streams keep a message, default 30 (1 to 365); the same in every service, since the inbox keeps the ids a day longer |
| `AUTH_JWKS_URL`, `AUTH_ISSUER`, `AUTH_AUDIENCE` | Where the token signing keys are, the issuer and the audience (`chance`); required; tokens are always verified |
| `AUTH_ROLES_CLAIM`, `AUTH_TENANT_CLAIM` | Claim paths, default `realm_access.roles` (read for `platform-admin` only) and `organization` (exactly one organization; its group `/tenant-admin` or `/trader` in `organization.<alias>.groups` is the tenant role, token contract v2) |
| `SHUTDOWN_DELAY_MS` | After SIGTERM, how long readiness answers 503 before the server closes; default 5000 (0 locally), at most 15000 |
| `LOG_LEVEL` | `fatal` to `silent`, default `info`. Set here it stays; the chart leaves it to `runtime.json`, which can change it at any time |
| `RUNTIME_CONFIG_DIR` | The mounted directory of `runtime.json`; the chart sets it. Without it the log level stays that of the start |
| `RUNTIME_CONFIG_POLL_MS` | How often that file is read besides the watch, default 10000 (1000 to 3600000) |
| `SERVICE_VERSION` | The running version, in every log line (`version`), in the metric `service_info` and in the traces; default `unknown`. The image sets it itself, from its build argument `VERSION` (the commit) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Where the traces go, e.g. `http://tempo:4318`: the base address of a receiver of OTLP over HTTP. Without it none are sent (see "Traces") |

A production start with a missing or malformed setting stops at once with a message that names every problem (never a
value). The settings are environment variables, in the cluster from the chart's ConfigMap.

`DATABASE_URL`, the only secret, is a file there (ADR-064): the chart mounts the Secret `audit-env` read-only at
`/run/secrets/app`, and a file of `SECRETS_DIR` wins over a variable of the same name
([`src/secret-files.ts`](src/secret-files.ts), the same in every Node service). So the password is not in the environment,
which every child process inherits. The service reads it once, at start; the workflow `cluster` of
[`deployments`](https://github.com/RSO-ekipa10/deployments), which makes the Secret from the organization secret
`AUDIT_ENV`, restarts the Pods when it has changed.

`AUTH_ISSUER` in `helm/values-prod.yaml` is empty on purpose: its value, `https://<public host>/realms/chance`, comes
from the pipeline's public host. A version without it stops at start with "AUTH_ISSUER is required" (the old Pods
go on serving and the version is taken back) instead of answering every token with 401.

**Changing the log level** needs no restart in the cluster. `LOG_LEVEL` is a runtime key there (ADR-037): the chart
renders its value `runtime` into `runtime.json` of a ConfigMap of its own, and the service follows the mounted file
([`src/adapters/config/log-level-file.ts`](src/adapters/config/log-level-file.ts)). One line among the settings of audit in
`apps/values.yaml` of [`deployments`](https://github.com/RSO-ekipa10/deployments) does it, about a minute after Argo CD has
seen it: `"runtime.LOG_LEVEL": debug`. A level that does not exist is refused by the chart, and in a file made by hand it
changes nothing and gets a warning.

## Metrics

The service counts and times its requests: rate, errors and duration of the HTTP API in the Prometheus text format.
The names, the labels and the port are the same in every Node service of the platform, so one dashboard reads them
all; they come from one module, [`src/adapters/metrics/metrics.ts`](src/adapters/metrics/metrics.ts) (prom-client 15).

| Series | Type | Labels |
|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status_code`, `tenant` |
| `http_request_duration_seconds` | histogram, prom-client's default buckets (5 ms to 10 s) | `method`, `route`, `status_code`; no `tenant`, since each combination is 14 series and anybody can create a tenant |
| `db_pool_connections` | gauge | `state`: `total` (all the pool holds, at most `DATABASE_POOL_MAX`) or `idle` (not in use) |
| `db_pool_waiting_clients` | gauge | none |
| `service_info` | gauge, always 1 | `version`: the commit that runs, or `unknown` |
| `process_*`, `nodejs_*` | prom-client's default process metrics | |

- **Where.** `GET /metrics` on `METRICS_PORT` (9464), a listener of its own that answers `404` to every other path.
  The API port never serves `/metrics`, so the gateway cannot route to it. The listener starts before the API does
  and closes after it. Every service has the same default, so two of them started on one machine need different
  ports.
- **`route`** is the route's template (`/v1/audit`, `/v1/audit/verify`), or `unmatched` for a path no route matches and
  for a URL that does not decode, whose `400` Fastify gives before it looks for a route (duration 0, no tenant). The
  filters of a query string never become label values, so the number of series stays bounded.
- **`tenant`** is the tenant of the token the service verified, or `none`: no token, a token that was turned down, or
  one that names no organization. It is never read from a header or the query.
- **Errors** are the `status_code` values from 400 up, among them the `503` of a tenant whose log does not exist yet
  and of a verification that found no free slot. The duration runs from the arrival of the request to the end of its
  answer, the token check included, so a long verification shows there.
- **`499`** is a request whose client hung up before its answer was complete, with the time until then. Many of them on
  `/v1/audit/verify` mean that one piece of a log takes too long to check: `VERIFY_MAX_ENTRIES` is too high.
- **The database pool** is read at every scrape, so the three series show it as it is at that moment. Waiting clients
  above 0 mean that requests and consumers queue for a connection: the pool is the bottleneck, too small or its
  connections held too long. Without a database (`APP_ENV=local` and no `DATABASE_URL`) the series are absent.
- **In the chart** the port is the value `metrics.port`: rendered as `METRICS_PORT`, as the container port `metrics`
  and into the Pod annotations `prometheus.io/scrape: "true"`, `prometheus.io/port` and `prometheus.io/path: /metrics`,
  where Prometheus finds its target. The Service does not expose it, and rendering fails when it equals
  `service.port`. With `networkPolicy.enabled`, only the namespace `networkPolicy.metrics.namespace` (`monitoring`)
  reaches the port. `podAnnotations` adds further annotations to the Pods and refuses the `prometheus.io/` ones.

Only the HTTP API is counted here; the events the consumers record are not, but the traces show each of them.

## Traces

A trace shows one request on its way through the services and where its time went. For audit it usually began in another
service: the event of a deposit is recorded in the trace of that deposit. The service takes part with OpenTelemetry
(ADR-072); the folder [`src/adapters/tracing`](src/adapters/tracing/tracing.ts) is the same in every Node service of the
platform.

| Span | Made for | Attributes besides the status |
|---|---|---|
| `GET /v1/audit` | each request, from its arrival to the end of its answer; `GET` alone when no route was found | `http.request.method`, `http.route`, `http.response.status_code`, `tenant.id` (of the checked token) |
| `process si.chance.markets.MarketOpened.v1` | each delivery of an event, from the broker's hands to the acknowledgement; `process` alone for a message that is no event | `messaging.system`, `messaging.operation.name`, `messaging.operation.type`, `messaging.destination.name` (the subject), `messaging.message.id` (the event's) |
| `INSERT audit_entries`, `SELECT set_config`, `COMMIT` | each statement: what it does and to which table, or which function it calls | `db.system.name`, `db.operation.name`, `db.collection.name` |
| `pool.connect` | the wait for a connection of the pool; long ones mean that the pool is the bottleneck | `db.system.name` |
| `GET identity` | each fetch of the signing keys | `http.request.method`, `server.address`, `server.port`, `http.response.status_code` |
| `inbox-purge` | each purge, a trace of its own | none |

- **Events.** The publishers send the `traceparent` of the request that wrote the event as a header of the message, and the
  span hangs on the one that published it: the time between the two is the time the event waited. An event given back to
  the broker has a failed span for each try, with `tenant_not_ready` when its tenant's log is still to come. A message
  without the header is recorded like any other, without a span.
- **An entry knows nothing of the trace.** Neither the row nor its hash holds it, so the chain is the same with traces and
  without. From an entry to its trace the way is the log: the line "Recorded an event" has the event's id and `trace_id`,
  and the `correlationId` of the request behind the event, by which the other services' lines of that request are found.
- **From the log to the trace.** Every line about a request, an event or a purge has `trace_id` and `span_id`.
- **Where they go.** To `OTEL_EXPORTER_OTLP_ENDPOINT` with OTLP over HTTP, in batches every 2 s and beside the work. Without
  it nothing is sent and the SDK is not loaded; the log lines still name the trace a request or an event came with.
- **All are kept**, unless the `traceparent` says that its trace is not (the sampled flag). A verification has about six
  spans for every 500 entries, since it reads each page in a transaction of its own.
- **A store that is slow or gone** costs neither a request nor an event anything: at most 2048 spans wait, a batch is given
  up after 5 s and the shutdown waits 2 s for the last one. The log has one line when it starts and one when it is over.
- **What is left out.** No span has a statement or its values, anything of an event's data, a URL with its filters, a header
  or a user id. A failed span has the code or the class of the error (`error.type`), never its message.
- **No span** for the probes, for `/metrics` and for the wait for the next event.
- **In the chart** the address is the value `tracing.endpoint`, empty by default and rendered as
  `OTEL_EXPORTER_OTLP_ENDPOINT` when it is not. With it, the NetworkPolicy opens the way to its port in the namespace
  `networkPolicy.egress.tracesNamespace` (`monitoring`); the store may need a rule that lets this namespace in.

## Scaling on the backlog

With `keda.enabled` a second Pod runs while many events wait (ADR-063). It is off by default and in prod, since it needs
[KEDA](https://keda.sh) in the cluster, which is an add-on of AKS.

- **On what.** On the lag of the four durable consumers, which KEDA reads from the broker's monitoring port: the messages
  the broker has still to hand out plus those that wait for their acknowledgement. There is one Pod for every 50
  (`keda.lagThreshold`), and the consumer furthest behind decides. The second Pod comes a little above 50 and goes once the
  lag has been 50 or less for five minutes.
- **What counts without being work.** The messages a Pod has fetched, up to 10 per consumer. And every event given back for
  a later try, because its tenant has no log yet or the database is away: more than 50 of those bring a second Pod that
  cannot help. It does no harm, and the service's log says what they wait for.
- **Why it is safe.** Each event is recorded once and each chain stays one line, whichever Pod gets the event (see
  [Events](#events)). The events of one tenant still line up for its lock, so a burst of a single one gains less.
- **Why two at most.** Each Pod may open 5 connections (`DATABASE_POOL_MAX`), and
  [`database`](https://github.com/RSO-ekipa10/database) gives the role of audit 13: enough for two and for the canary of an update, not for a third.
- **An update has a gap.** For the same reason an update starts no third Pod: an old one goes before a new one comes
  (`maxSurge: 0`, `maxUnavailable: 1`). When only one runs, nobody can read the log until the new one is ready. No event is
  lost, they wait on the broker. With `keda.enabled` off the new Pod comes first.
- **Who sets the count.** Only KEDA. The chart leaves `replicas` out, or Argo CD would put it back to 1 each time, and a
  count set by hand does not last. KEDA works through a HorizontalPodAutoscaler, `keda-hpa-audit`. It belongs to the
  ScaledObject and is not in Git; Argo CD neither calls it a difference nor deletes it.
- **When KEDA cannot read the broker**, the count stays as it is and the ScaledObject is not ready. Argo CD would call audit
  "Degraded" for that and take a good version back; a health rule in
  [`deployments`](https://github.com/RSO-ekipa10/deployments) keeps it "Healthy".

To show it, in this order:

1. The add-on on: "KEDA on" in the README of
   [`infrastructure`](https://github.com/RSO-ekipa10/infrastructure#scaling-the-cluster). Without it the cluster does not
   know the kind ScaledObject, and the sync of audit fails.
2. One line in `apps/values.yaml` of [`deployments`](https://github.com/RSO-ekipa10/deployments), as a pull request:

   ```yaml
   services:
     audit: { canary: true, settings: { "keda.enabled": true, "resources.limits.cpu": 75m } }
   ```

   The limit is there for the demonstration only. One Pod without it kept up with 80 events a second in AKS and with 300 on
   a developer's machine, so ordinary use brings no second Pod. An event costs about 1.4 ms of the processor: 75m is
   enough for some 55 a second, and still starts audit well within the minute it has.
3. Watch it while about 70 events a second come; a share link made and revoked is two. The gateway lets one address make 100
   requests a second.

   ```bash
   kubectl get scaledobject,hpa -n prod      # audit is READY; keda-hpa-audit has four targets, one per consumer
   kubectl get pods -n prod -l app.kubernetes.io/name=audit --watch
   ```

   The targets are `<unknown>` until KEDA's metrics server has found the one of KEDA's two operators that answers, more than
   three minutes after the add-on came on. No Pod comes before that.

   | In AKS, 2026-12-26, 57 events a second | |
   |---|---|
   | one Pod with 75m | 16 s behind after a minute and a half |
   | the second Pod | made as soon as KEDA had numbers, reading 11 s later |
   | the log is less than a second behind again | 48 s after the second Pod was made, with the events still coming |
   | the second Pod goes | five minutes after the backlog was gone |

4. Once the second Pod is gone, the line back to `audit: { canary: true }`: the canary of that update would be a third Pod.
   Wait until `kubectl get scaledobject -n prod` finds nothing. KEDA has to run for that: the object goes only after KEDA
   has let go of it.
5. Only now the add-on off ("KEDA off" there). The other way round Git asks for a kind that the cluster no longer knows,
   and no version of audit gets in any more.

If the add-on stays on for good, `keda.enabled: true` belongs in `helm/values-prod.yaml` instead.

## Run and test

```bash
npm ci
npm run lint
npm run typecheck
npm test                      # unit, web, contract and chart tests; npm test -- --coverage for the 80 % gate
npm run test:integration      # PostgreSQL 18 and NATS in containers (needs a Docker daemon)
npm run build && APP_ENV=local npm start
docker build -t audit .
docker compose up -d --build  # PostgreSQL, NATS and audit; compose.yaml explains the settings
helm lint helm -f helm/values-prod.yaml && helm template audit helm -f helm/values-prod.yaml | kubeconform -strict
```

The pipeline runs the integration tests on every pull request too.

What [When something fails](#when-something-fails) promises is tested without Docker too: `tests/outages.test.ts` starts
`src/main.ts` against small stand-ins for the identity provider, PostgreSQL, NATS and the store for the traces
(`tests/support`) that hang, go away and come back.

Two things are checked by their text only. `tests/web/metrics-wiring.test.ts` reads the metrics lines of `src/main.ts`,
which is outside the coverage. `tests/chart.test.ts` reads the chart's files for the metrics port and the address of the
traces: the chart lints and renders without the scrape annotations, the port name, the NetworkPolicy rule or the address,
and nothing else would notice that Prometheus has stopped scraping or that the traces go nowhere. It reads the
ScaledObject too, for which kubeconform has no schema.

**Run it end to end**, with no cluster and no identity provider. Start PostgreSQL and NATS, build the service and start
it with every setting given, as in production; the key set address is the script's:

```bash
docker compose up -d postgres nats
npm run build
PORT=8080 DATABASE_URL=postgres://audit:audit@127.0.0.1:5432/audit NATS_URL=nats://127.0.0.1:4222 \
  AUTH_JWKS_URL=http://127.0.0.1:8099/ AUTH_ISSUER=http://localhost:8081/realms/chance AUTH_AUDIENCE=chance npm start
DATABASE_URL=postgres://audit:audit@127.0.0.1:5432/audit npm run e2e:local   # in a second terminal
```

The script is everybody but audit. As the identity provider it serves a key set and signs tokens; as the four
publishers it sends events for two tenants; as the owner of the database it changes a row at the end. It checks that

- an event of a tenant without a log waits until the tenant's `TenantCreated` is recorded, and the API answers
  `503 tenant_not_ready` meanwhile;
- a repeated event, an event type nobody knows and a message that is no event end as [Events](#events) says;
- the filters (`type`, `correlationId`, `subject`, `actor`, `from`, `to`) and the cursor answer as they should;
- tenant A's admin sees tenant A's entries only, a trader gets 403, and a missing token or one signed with another
  key 401;
- `verify` is valid, and after the row was changed (the trigger refuses that until its owner switches it off) names
  the changed entry in `brokenAtSeq`.

Without `DATABASE_URL` the script skips the last check. It can run again against the same service: every run makes
new tenants, and waits up to half a minute until the service fetches the new key set; only then does it publish the
event that has to wait for its tenant. On a fresh broker it also waits, before it publishes anything, until audit's
four consumers exist: they look for their streams again after a pause that grows to 30 s.

## Delivery

Pull requests run lint, type check, tests with coverage and the chart checks; a push to `main` also builds the image
once and pushes it to Docker Hub. The steps live in the organization's shared workflow; see
[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). A push to `main` also releases the version: the pipeline writes the commit and the image digest into the repository
[`deployments`](https://github.com/RSO-ekipa10/deployments), from where Argo CD brings them into the namespace `prod`, runs
the smoke test and has a failed version taken back.

An update begins with a canary (`templates/canary.yaml`, ADR-075; `deployments` turns it on): one Pod of the new version gets a
share of the real requests for a minute. A judge beside the service repeats the smoke test and counts the answers with 5xx.
Only then does the Deployment get the version; when the canary fails, it stays as it was. A Pod whose smoke test fails from
the start gets no request at all, since the Service sends them only to Pods whose containers are all ready. With `keda.enabled` there is no canary: beside two Pods
it would leave the role no connection to spare.

In `prod` a NetworkPolicy closes the Pods in both directions. In come the gateway, Prometheus and the smoke test; out go
calls to PostgreSQL, NATS and `identity`, traces, and questions to the cluster's DNS. The log holds what happened in every
organization, so a Pod that somebody took over must have nowhere to send it: the internet is shut, and so is the metadata
address of the node. Whatever audit is to call from now on needs its line in `networkPolicy.egress.apps`.
