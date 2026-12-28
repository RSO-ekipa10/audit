// Typed configuration, checked once at start: environment variables, and for the secrets the files of SECRETS_DIR, which
// a local run does without. A bad or missing setting stops the start with one message naming every problem; values are
// never printed (they may hold passwords).

import { SecretFilesError, withSecretFiles } from "./secret-files.js";
import { VERIFY_MAX_ENTRIES } from "./usecases/verify-chain.js";

/** The file in RUNTIME_CONFIG_DIR with the runtime key LOG_LEVEL (ADR-037). */
export const RUNTIME_CONFIG_FILE_NAME = "runtime.json";

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];

export interface AuthConfig {
  jwksUrl: string;
  issuer: string;
  audience: string;
  rolesClaim: string;
  tenantClaim: string;
}

export interface Config {
  /** "local" allows in-memory replacements; any other value (default "production") requires every setting. */
  appEnv: string;
  isLocal: boolean;
  /** The commit the image was built from, set by the image itself; "unknown" for any other build. */
  version: string;
  port: number;
  /** Where the listener of GET /metrics binds; never the API port. */
  metricsPort: number;
  logLevel: string;
  /** The environment set LOG_LEVEL, so the mounted file does not change it. */
  logLevelFixed: boolean;
  /** The mounted directory of runtime.json; null: no file is read. */
  runtimeConfigDir: string | null;
  /** The file is also read this often, since a ConfigMap update swaps a link that a watch can miss. */
  runtimeConfigPollMs: number;
  /** Where the traces go (OTLP over HTTP); null sends none. */
  tracesEndpoint: string | null;
  /** Null only in local mode: the service then keeps its data in memory. */
  databaseUrl: string | null;
  databasePoolMax: number;
  /** The longest one statement may take, waits for a lock included. */
  databaseStatementTimeoutMs: number;
  /** When the service refuses requests at the door: too many in progress, or an event loop that lags this much. */
  load: { maxInFlight: number; maxInFlightPerTenant: number; maxEventLoopDelayMs: number };
  /** Null only in local mode: the service then consumes no events. */
  natsUrl: string | null;
  /** The most entries of a log that one request checks; the caller asks for the next piece with another one. */
  verifyMaxEntries: number;
  /** How long the publishers' streams keep a message, the same setting in every service; the inbox outlasts it. */
  streamMaxAgeDays: number;
  auth: AuthConfig;
  /**
   * After SIGTERM the service answers 503 on the readiness probe and keeps serving for this long, so the load balancer
   * and the endpoints stop sending requests; only then does it close the server, the consumers and the pool.
   */
  shutdownDelayMs: number;
}

/** Longest drain delay: with the 10 seconds a shutdown may take after it, it ends inside the chart's 30 seconds. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

// Token settings of a local run, for a Keycloak on port 8081. Tokens are verified there too.
const LOCAL_AUTH = {
  jwksUrl: "http://localhost:8081/realms/chance/protocol/openid-connect/certs",
  issuer: "http://localhost:8081/realms/chance",
  audience: "chance",
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  let settings = env;
  try {
    settings = withSecretFiles(env);
  } catch (error) {
    if (!(error instanceof SecretFilesError)) throw error;
    problems.push(error.message);
  }
  const text = (name: string): string | undefined => {
    const value = settings[name]?.trim();
    return value ? value : undefined;
  };
  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const raw = text(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be an integer from ${min} to ${max}`);
      return fallback;
    }
    return value;
  };
  const url = (name: string, protocols: readonly string[], value: string | undefined): string | null => {
    if (value === undefined) return null;
    try {
      if (protocols.includes(new URL(value).protocol)) return value;
    } catch {
      // Reported below.
    }
    problems.push(`${name} must be a URL starting with ${protocols.map((p) => `${p}//`).join(" or ")}`);
    return null;
  };

  const appEnv = text("APP_ENV") ?? "production";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(appEnv)) problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";
  const required = (name: string, hint: string): string | undefined => {
    const value = text(name);
    if (value === undefined && !isLocal) problems.push(`${name} is required (${hint}); only APP_ENV=local may leave it out`);
    return value;
  };

  const logLevel = text("LOG_LEVEL") ?? "info";
  if (!LOG_LEVELS.includes(logLevel)) problems.push(`LOG_LEVEL must be one of: ${LOG_LEVELS.join(", ")}`);

  const databaseUrl = url("DATABASE_URL", ["postgres:", "postgresql:"], required("DATABASE_URL", "the connection string of the service's PostgreSQL database"));
  const natsUrl = url("NATS_URL", ["nats:", "tls:"], required("NATS_URL", "the NATS server"));

  const authText = (name: string, local: string, hint: string): string => required(name, hint) ?? local;
  const jwksUrl = url("AUTH_JWKS_URL", ["http:", "https:"], authText("AUTH_JWKS_URL", LOCAL_AUTH.jwksUrl, "the JWKS URL of the identity provider"));
  const auth: AuthConfig = {
    jwksUrl: jwksUrl ?? LOCAL_AUTH.jwksUrl,
    issuer: authText("AUTH_ISSUER", LOCAL_AUTH.issuer, "the issuer (iss) of the tokens"),
    audience: authText("AUTH_AUDIENCE", LOCAL_AUTH.audience, "the audience (aud) of the tokens"),
    rolesClaim: text("AUTH_ROLES_CLAIM") ?? "realm_access.roles",
    tenantClaim: text("AUTH_TENANT_CLAIM") ?? "organization",
  };

  const port = integer("PORT", 8080, 1, 65535);
  const metricsPort = integer("METRICS_PORT", 9464, 1, 65535);
  // The gateway routes to the API port, so /metrics must not be reachable there; and two listeners need two ports.
  if (metricsPort === port) problems.push("METRICS_PORT must differ from PORT (the API port never serves /metrics)");

  const maxInFlight = integer("MAX_REQUESTS_IN_FLIGHT", 100, 1, 10_000);
  const config: Config = {
    appEnv,
    isLocal,
    version: text("SERVICE_VERSION") ?? "unknown",
    port,
    metricsPort,
    logLevel,
    logLevelFixed: text("LOG_LEVEL") !== undefined,
    runtimeConfigDir: text("RUNTIME_CONFIG_DIR") ?? null,
    runtimeConfigPollMs: integer("RUNTIME_CONFIG_POLL_MS", 10_000, 1000, 3_600_000),
    tracesEndpoint: url("OTEL_EXPORTER_OTLP_ENDPOINT", ["http:", "https:"], text("OTEL_EXPORTER_OTLP_ENDPOINT")),
    databaseUrl,
    databasePoolMax: integer("DATABASE_POOL_MAX", 5, 1, 50),
    databaseStatementTimeoutMs: integer("DATABASE_STATEMENT_TIMEOUT_MS", 5000, 100, 60_000),
    load: {
      maxInFlight,
      maxInFlightPerTenant: integer("MAX_REQUESTS_IN_FLIGHT_PER_TENANT", Math.ceil(maxInFlight / 2), 1, maxInFlight),
      maxEventLoopDelayMs: integer("MAX_EVENT_LOOP_DELAY_MS", 500, 20, 10_000),
    },
    natsUrl,
    verifyMaxEntries: integer("VERIFY_MAX_ENTRIES", VERIFY_MAX_ENTRIES, 500, 1_000_000),
    streamMaxAgeDays: integer("STREAM_MAX_AGE_DAYS", 30, 1, 365),
    auth,
    // A local run gets no traffic routed to it, so it does not wait.
    shutdownDelayMs: integer("SHUTDOWN_DELAY_MS", isLocal ? 0 : 5000, 0, MAX_SHUTDOWN_DELAY_MS),
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
