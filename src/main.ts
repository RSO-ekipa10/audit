import { createRemoteJWKSet } from "jose";
import type pg from "pg";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { runMigrations } from "./adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "./adapters/postgres/postgres-store.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown } from "./shutdown.js";
import type { Logger, Store } from "./usecases/ports.js";
import { buildApp } from "./web/app.js";

// Composition root: configuration -> adapters -> use cases -> web application. Nothing else wires things together.

// The database may come up after the service (a fresh cluster): migrations are tried for about 30 s.
const MIGRATION_ATTEMPTS = 10;
const MIGRATION_RETRY_MS = 3000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function migrate(pool: pg.Pool, logger: Logger): Promise<void> {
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
  const logger = createLogger(config.logLevel);
  logger.info({ appEnv: config.appEnv }, "Starting audit");

  // Adapters. Without a database (local only) the log stays in memory.
  let store: Store;
  let pool: pg.Pool | null = null;
  if (config.databaseUrl !== null) {
    pool = createPool(config.databaseUrl, config.databasePoolMax);
    pool.on("error", (error) => logger.error({ err: error }, "An idle database connection failed"));
    await migrate(pool, logger);
    store = new PostgresStore(pool, logger);
  } else {
    logger.warn({}, "DATABASE_URL is not set: the log stays in memory (APP_ENV=local)");
    store = new MemoryStore();
  }

  // True from the first SIGTERM on; the readiness probe reads it.
  let shuttingDown = false;

  const app = buildApp({
    logger,
    auth: {
      issuer: config.auth.issuer,
      audience: config.auth.audience,
      getKey: createRemoteJWKSet(new URL(config.auth.jwksUrl), { timeoutDuration: 3000 }),
      rolesClaim: config.auth.rolesClaim,
      tenantClaim: config.auth.tenantClaim,
    },
    health: { ping: () => store.ping(), isDraining: () => shuttingDown },
  });
  await app.listen({ host: "0.0.0.0", port: config.port });

  // Graceful shutdown (SIGTERM from Kubernetes, SIGINT from a terminal); order and timing are in src/shutdown.ts.
  const shutdown = createShutdown(
    {
      drain: () => {
        shuttingDown = true;
      },
      closeServer: async () => {
        await app.close();
      },
      stopConsumers: () => Promise.resolve(),
      closeDatabase: async () => {
        await pool?.end();
      },
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((error: unknown) => {
  console.error("audit failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
