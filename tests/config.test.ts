import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, MAX_SHUTDOWN_DELAY_MS, loadConfig } from "../src/config.js";

const production = {
  APP_ENV: "production",
  DATABASE_URL: "postgres://audit:secret-password@db:5432/audit",
  NATS_URL: "nats://nats:4222",
  AUTH_JWKS_URL: "http://identity:8080/realms/chance/protocol/openid-connect/certs",
  AUTH_ISSUER: "http://identity:8080/realms/chance",
  AUTH_AUDIENCE: "chance",
};

function problemsOf(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  return [];
}

describe("loadConfig", () => {
  it("accepts a full production setting and fills in the defaults", () => {
    expect(loadConfig(production)).toEqual({
      appEnv: "production",
      isLocal: false,
      version: "unknown",
      port: 8080,
      metricsPort: 9464,
      logLevel: "info",
      logLevelFixed: false,
      runtimeConfigDir: null,
      runtimeConfigPollMs: 10_000,
      tracesEndpoint: null,
      databaseUrl: production.DATABASE_URL,
      databasePoolMax: 5,
      databaseStatementTimeoutMs: 5000,
      load: { maxInFlight: 100, maxInFlightPerTenant: 50, maxEventLoopDelayMs: 500 },
      natsUrl: production.NATS_URL,
      verifyMaxEntries: 100_000,
      streamMaxAgeDays: 30,
      auth: {
        jwksUrl: production.AUTH_JWKS_URL,
        issuer: production.AUTH_ISSUER,
        audience: "chance",
        rolesClaim: "realm_access.roles",
        tenantClaim: "organization",
      },
      shutdownDelayMs: 5000,
    });
  });

  it("treats a missing APP_ENV as production and names every missing setting at once", () => {
    const problems = problemsOf({});
    expect(problems).toHaveLength(5);
    for (const name of ["DATABASE_URL", "NATS_URL", "AUTH_JWKS_URL", "AUTH_ISSUER", "AUTH_AUDIENCE"]) {
      expect(problems.some((problem) => problem.startsWith(`${name} is required`))).toBe(true);
    }
  });

  it("lets only APP_ENV=local run with nothing set: memory store, no events, local token settings, no drain delay", () => {
    const config = loadConfig({ APP_ENV: "local" });
    expect(config).toMatchObject({ isLocal: true, databaseUrl: null, natsUrl: null, shutdownDelayMs: 0 });
    expect(config.auth.audience).toBe("chance");
    expect(config.auth.jwksUrl).toContain("localhost:8081");
  });

  it("keeps a token setting of its own in local mode", () => {
    expect(loadConfig({ APP_ENV: "local", AUTH_AUDIENCE: "chance-test" }).auth.audience).toBe("chance-test");
  });

  it.each(["Local", "1local", "lo cal", "a".repeat(33)])("refuses the APP_ENV %j", (appEnv) => {
    expect(problemsOf({ ...production, APP_ENV: appEnv })).toEqual(["APP_ENV must be lowercase letters, digits and dashes"]);
  });

  it("checks the protocols of the URLs and never prints a value", () => {
    const problems = problemsOf({ ...production, DATABASE_URL: "mysql://u:hunter2@db/x", NATS_URL: "http://nats", AUTH_JWKS_URL: "ftp://identity/certs" });
    expect(problems).toEqual([
      "DATABASE_URL must be a URL starting with postgres:// or postgresql://",
      "NATS_URL must be a URL starting with nats:// or tls://",
      "AUTH_JWKS_URL must be a URL starting with http:// or https://",
    ]);
    expect(problems.join(" ")).not.toContain("hunter2");
    expect(problemsOf({ ...production, DATABASE_URL: "not a url" })).toEqual(["DATABASE_URL must be a URL starting with postgres:// or postgresql://"]);
  });

  it("reads numbers as integers inside their range", () => {
    expect(loadConfig({ ...production, PORT: "9090", DATABASE_POOL_MAX: "12", SHUTDOWN_DELAY_MS: "0" })).toMatchObject({ port: 9090, databasePoolMax: 12, shutdownDelayMs: 0 });
    expect(problemsOf({ ...production, PORT: "0" })).toEqual(["PORT must be an integer from 1 to 65535"]);
    expect(problemsOf({ ...production, PORT: "80.5" })).toEqual(["PORT must be an integer from 1 to 65535"]);
    expect(problemsOf({ ...production, DATABASE_POOL_MAX: "51" })).toEqual(["DATABASE_POOL_MAX must be an integer from 1 to 50"]);
    expect(problemsOf({ ...production, SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS + 1) })).toEqual([`SHUTDOWN_DELAY_MS must be an integer from 0 to ${MAX_SHUTDOWN_DELAY_MS}`]);
    expect(problemsOf({ ...production, PORT: "abc" })).toHaveLength(1);
    expect(loadConfig({ ...production, STREAM_MAX_AGE_DAYS: "45" }).streamMaxAgeDays).toBe(45);
    expect(problemsOf({ ...production, STREAM_MAX_AGE_DAYS: "366" })).toEqual(["STREAM_MAX_AGE_DAYS must be an integer from 1 to 365"]);
    expect(loadConfig({ ...production, VERIFY_MAX_ENTRIES: "5000" }).verifyMaxEntries).toBe(5000);
    expect(problemsOf({ ...production, VERIFY_MAX_ENTRIES: "0" })).toEqual(["VERIFY_MAX_ENTRIES must be an integer from 500 to 1000000"]);
  });

  it("takes the limits of a statement and of the requests in progress, none of which may be 0: that would refuse everything", () => {
    const set = { DATABASE_STATEMENT_TIMEOUT_MS: "900", MAX_REQUESTS_IN_FLIGHT: "40", MAX_REQUESTS_IN_FLIGHT_PER_TENANT: "10", MAX_EVENT_LOOP_DELAY_MS: "250" };
    expect(loadConfig({ ...production, ...set })).toMatchObject({ databaseStatementTimeoutMs: 900, load: { maxInFlight: 40, maxInFlightPerTenant: 10, maxEventLoopDelayMs: 250 } });
    for (const name of Object.keys(set)) expect(problemsOf({ ...production, [name]: "0" })).toEqual([expect.stringMatching(new RegExp(`^${name} must be an integer from`))]);
  });

  it("gives a tenant half of the places, rounded up, and never more than there are", () => {
    expect(loadConfig({ ...production, MAX_REQUESTS_IN_FLIGHT: "7" }).load.maxInFlightPerTenant).toBe(4);
    expect(problemsOf({ ...production, MAX_REQUESTS_IN_FLIGHT: "7", MAX_REQUESTS_IN_FLIGHT_PER_TENANT: "8" })).toEqual(["MAX_REQUESTS_IN_FLIGHT_PER_TENANT must be an integer from 1 to 7"]);
  });

  it("puts the metrics listener on 9464 unless METRICS_PORT says otherwise, in production and locally", () => {
    expect(loadConfig(production).metricsPort).toBe(9464);
    expect(loadConfig({ APP_ENV: "local" }).metricsPort).toBe(9464);
    expect(loadConfig({ ...production, METRICS_PORT: "9100" })).toMatchObject({ port: 8080, metricsPort: 9100 });
    for (const value of ["0", "65536", "9464.5", "metrics"]) {
      expect(problemsOf({ ...production, METRICS_PORT: value }), value).toEqual(["METRICS_PORT must be an integer from 1 to 65535"]);
    }
  });

  it("refuses the same port for the API and the metrics, whichever of the two was moved", () => {
    const same = ["METRICS_PORT must differ from PORT (the API port never serves /metrics)"];
    expect(problemsOf({ ...production, METRICS_PORT: "8080" })).toEqual(same);
    expect(problemsOf({ ...production, PORT: "9464" })).toEqual(same);
    expect(problemsOf({ ...production, PORT: "7000", METRICS_PORT: "7000" })).toEqual(same);
    expect(loadConfig({ ...production, PORT: "9464", METRICS_PORT: "8080" })).toMatchObject({ port: 9464, metricsPort: 8080 });
  });

  it("takes the version the image was built with, and calls an empty one unknown", () => {
    expect(loadConfig({ ...production, SERVICE_VERSION: "4f2e1b3" }).version).toBe("4f2e1b3");
    expect(loadConfig({ ...production, SERVICE_VERSION: "" }).version).toBe("unknown");
  });

  it("sends traces nowhere unless it is told where, and takes http:// and https:// only", () => {
    expect(loadConfig({ ...production, OTEL_EXPORTER_OTLP_ENDPOINT: "" }).tracesEndpoint).toBeNull();
    expect(loadConfig({ ...production, OTEL_EXPORTER_OTLP_ENDPOINT: "http://tempo:4318" }).tracesEndpoint).toBe("http://tempo:4318");
    expect(problemsOf({ ...production, OTEL_EXPORTER_OTLP_ENDPOINT: "tempo:4318" })).toEqual(["OTEL_EXPORTER_OTLP_ENDPOINT must be a URL starting with http:// or https://"]);
  });

  it("checks the log level", () => {
    expect(loadConfig({ ...production, LOG_LEVEL: "debug" }).logLevel).toBe("debug");
    expect(problemsOf({ ...production, LOG_LEVEL: "loud" })[0]).toMatch(/^LOG_LEVEL must be one of: fatal, error/);
  });

  it("lets the mounted file change the log level, unless the environment set it", () => {
    expect(loadConfig(production)).toMatchObject({ runtimeConfigDir: null, logLevelFixed: false });
    const mounted = loadConfig({ ...production, RUNTIME_CONFIG_DIR: "/etc/audit/runtime", RUNTIME_CONFIG_POLL_MS: "2000", LOG_LEVEL: "info" });
    expect(mounted).toMatchObject({ runtimeConfigDir: "/etc/audit/runtime", runtimeConfigPollMs: 2000, logLevelFixed: true });
    expect(problemsOf({ ...production, RUNTIME_CONFIG_POLL_MS: "10" })).toEqual(["RUNTIME_CONFIG_POLL_MS must be an integer from 1000 to 3600000"]);
  });

  it("trims values and treats a blank one as missing", () => {
    expect(loadConfig({ ...production, PORT: " 8081 " }).port).toBe(8081);
    expect(problemsOf({ ...production, DATABASE_URL: "   " })).toEqual(["DATABASE_URL is required (the connection string of the service's PostgreSQL database); only APP_ENV=local may leave it out"]);
  });

  it("takes the claim paths of the tokens from the environment", () => {
    expect(loadConfig({ ...production, AUTH_ROLES_CLAIM: "roles", AUTH_TENANT_CLAIM: "tenant" }).auth).toMatchObject({ rolesClaim: "roles", tenantClaim: "tenant" });
  });

  it("carries every problem in a ConfigError", () => {
    const error = (() => {
      try {
        return loadConfig({ APP_ENV: "x y" });
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toMatch(/^Invalid configuration:\n- APP_ENV/);
  });
});

describe("the settings in files of SECRETS_DIR", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "audit-secrets-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("give the database's address, before a variable of the same name", () => {
    writeFileSync(join(dir, "DATABASE_URL"), "postgres://audit:from-the-file@db:5432/audit\n");

    expect(loadConfig({ ...production, SECRETS_DIR: dir }).databaseUrl).toBe("postgres://audit:from-the-file@db:5432/audit");
  });

  it("are missed by name when the Secret is not there, and a wrong one is named without its value", () => {
    const { DATABASE_URL: _url, ...variables } = production;
    expect(problemsOf({ ...variables, SECRETS_DIR: dir })).toEqual([expect.stringMatching(/^DATABASE_URL is required/)]);

    writeFileSync(join(dir, "DATABASE_URL"), "mysql://audit:pw-of-the-file@db/audit");
    expect(problemsOf({ ...variables, SECRETS_DIR: dir }).join()).toMatch(/^DATABASE_URL must be (?!.*pw-of-the-file)/);
  });

  it("stop the start when the directory is not there, with its name beside the other problems", () => {
    const gone = join(dir, "gone");
    expect(problemsOf({ ...production, SECRETS_DIR: gone, PORT: "none" })).toEqual([
      `SECRETS_DIR: the directory ${gone} cannot be read (ENOENT)`,
      "PORT must be an integer from 1 to 65535",
    ]);
  });
});
