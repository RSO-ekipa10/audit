import { join } from "node:path";
import type pg from "pg";
import { logLevelFile } from "./adapters/config/log-level-file.js";
import { InboxPurge, inboxKeepMs } from "./adapters/inbox-purge.js";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { createMetrics, startMetricsServer } from "./adapters/metrics/metrics.js";
import { NatsEventConsumer } from "./adapters/nats/nats-event-consumer.js";
import { MIGRATIONS_DIRS, runMigrations } from "./adapters/postgres/migrate.js";
import { PostgresStore, createMigrationPool, createPool } from "./adapters/postgres/postgres-store.js";
import { SchemaRecheck } from "./adapters/postgres/schema-recheck.js";
import { databaseUnavailable } from "./adapters/postgres/unavailable.js";
import { systemClock } from "./adapters/system.js";
import { traceDatabase } from "./adapters/tracing/database.js";
import { inSpan } from "./adapters/tracing/span.js";
import { startTracing } from "./adapters/tracing/tracing.js";
import { ConfigError, LOG_LEVELS, RUNTIME_CONFIG_FILE_NAME, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, exitWhileStarting, registerShutdownSignals } from "./shutdown.js";
import { createUseCases } from "./usecases/application.js";
import type { Logger, Store } from "./usecases/ports.js";
import { streamHandlers } from "./usecases/record-event.js";
import { buildApp } from "./web/app.js";
import { tenantOfRequest } from "./web/auth.js";
import { signingKeys } from "./web/signing-keys.js";

// Composition root: configuration -> adapters -> use cases -> web application. Nothing else wires things together.

// The database may come up after the service (a fresh cluster): migrations are tried for about 30 s.
const MIGRATION_ATTEMPTS = 10;
const MIGRATION_RETRY_MS = 3000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function migrate(databaseUrl: string, logger: Logger): Promise<void> {
  const pool = createMigrationPool(databaseUrl);
  pool.on("error", (error) => logger.warn({ err: error }, "The connection for the migrations failed while idle"));
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await runMigrations(pool, logger);
        return;
      } catch (error) {
        if (attempt >= MIGRATION_ATTEMPTS) throw error;
        logger.warn({ attempt, err: error }, "The database is not ready for migrations, trying again");
        await sleep(MIGRATION_RETRY_MS);
      }
    }
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const logger = createLogger(config.logLevel, config.version);
  const started = exitWhileStarting(process, logger, (code) => process.exit(code));
  logger.info({ appEnv: config.appEnv }, "Starting audit");
  const tracing = await startTracing({ service: "audit", version: config.version, endpoint: config.tracesEndpoint, tenantOf: tenantOfRequest, logger });

  const levelFile = logLevelFile({
    path: config.runtimeConfigDir === null || config.logLevelFixed ? null : join(config.runtimeConfigDir, RUNTIME_CONFIG_FILE_NAME),
    pollMs: config.runtimeConfigPollMs,
    logger,
    levels: LOG_LEVELS,
  });
  await levelFile.start();

  // Adapters. Without a database (local only) the log stays in memory.
  let store: Store;
  let pool: pg.Pool | null = null;
  let recheck: SchemaRecheck | null = null;
  if (config.databaseUrl !== null) {
    pool = createPool(config.databaseUrl, config.databasePoolMax, config.databaseStatementTimeoutMs);
    pool.on("error", (error) => logger.error({ err: error }, "An idle database connection failed"));
    traceDatabase(pool);
    await migrate(config.databaseUrl, logger);
    // On the ordinary pool: its limits end a look that hangs, and the login has no connection to spare during an update.
    const connections = pool;
    recheck = new SchemaRecheck((signal) => runMigrations(connections, logger, MIGRATIONS_DIRS, signal), logger);
    recheck.start();
    store = new PostgresStore(pool, logger);
  } else {
    logger.warn({}, "DATABASE_URL is not set: the log stays in memory (APP_ENV=local)");
    store = new MemoryStore();
  }
  const deps = { store, clock: systemClock, logger };

  // Every event of the four streams becomes an entry. Without NATS (local only) nothing arrives and the log stays empty.
  const consumer =
    config.natsUrl === null
      ? null
      : new NatsEventConsumer(
          config.natsUrl,
          logger,
          streamHandlers(deps).map(({ stream, handler }) => ({ stream: stream.stream, durable: stream.consumer, filterSubject: stream.subjects, handler })),
        );

  const inboxPurge = new InboxPurge({
    ...deps,
    // A trace of its own for each purge.
    store: { purgeInbox: (olderThan) => inSpan("inbox-purge", {}, () => store.purgeInbox(olderThan)) },
    keepMs: inboxKeepMs(config.streamMaxAgeDays),
  });

  // True from the first SIGTERM on; the readiness probe reads it.
  let shuttingDown = false;

  // The pool's gauges come with a database; the memory store has no pool to report.
  const metrics = createMetrics({ tenantOf: tenantOfRequest, version: config.version, pool: pool ?? undefined });

  const app = buildApp({
    logger,
    metrics,
    tracing,
    isUnavailable: databaseUnavailable,
    load: config.load,
    auth: {
      issuer: config.auth.issuer,
      audience: config.auth.audience,
      getKey: signingKeys(new URL(config.auth.jwksUrl), {
        onStale: (error) => logger.warn({ err: error }, "The signing keys cannot be fetched again; the last ones stand in"),
      }),
      rolesClaim: config.auth.rolesClaim,
      tenantClaim: config.auth.tenantClaim,
    },
    health: { ping: () => store.ping(), isDraining: () => shuttingDown, refusedConsumers: () => consumer?.refused() ?? [] },
    useCases: createUseCases(deps, { verifyMaxEntries: config.verifyMaxEntries }),
  });

  // A listener of its own: the API port, which the gateway routes to, never serves /metrics.
  const metricsServer = await startMetricsServer(metrics.registry, { port: config.metricsPort });
  logger.info({ port: metricsServer.port }, "Serving GET /metrics");

  await app.listen({ host: "0.0.0.0", port: config.port });
  consumer?.start();
  inboxPurge.start();

  // Graceful shutdown (SIGTERM from Kubernetes, SIGINT from a terminal); order and timing are in src/shutdown.ts.
  const shutdown = createShutdown(
    {
      drain: () => {
        shuttingDown = true;
        recheck?.cancel();
      },
      // The API first: a scrape that comes while it closes still reads the requests that were in flight.
      closeServer: async () => {
        await app.close();
        await metricsServer.close();
      },
      // The message in hand is finished and acknowledged first; the rest stays on the broker for the next instance.
      stopConsumers: async () => {
        await consumer?.stop();
        await inboxPurge.stop();
      },
      closeDatabase: async () => {
        await recheck?.stop();
        await pool?.end();
      },
      stopTracing: () => {
        levelFile.stop();
        return tracing.stop();
      },
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(process, shutdown);
  started();
}

main().catch((error: unknown) => {
  console.error("audit failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
