import { Writable } from "node:stream";
import type { JWTVerifyGetKey } from "jose";
import { createLogger } from "../../src/logger.js";
import { NotFound, TenantNotReady, ValidationFailed } from "../../src/usecases/errors.js";
import type { Logger } from "../../src/usecases/ports.js";
import { buildApp } from "../../src/web/app.js";
import { authenticate, requireAuth, requireTenantAdmin } from "../../src/web/auth.js";
import type { AuthOptions } from "../../src/web/auth.js";
import { AUDIENCE, ISSUER, createTestKeys } from "./tokens.js";

export const TENANT_A = "018f3c1e-7a00-7000-8000-0000000000aa";
export const TENANT_B = "018f3c1e-7a00-7000-8000-0000000000bb";

/** Keeps every log call, so a test can look at what was logged. */
export class RecordingLogger implements Logger {
  readonly lines: Array<{ level: string; fields: object; message: string | undefined }> = [];
  info(fields: object, message?: string): void {
    this.lines.push({ level: "info", fields, message });
  }
  warn(fields: object, message?: string): void {
    this.lines.push({ level: "warn", fields, message });
  }
  error(fields: object, message?: string): void {
    this.lines.push({ level: "error", fields, message });
  }
}

/**
 * The web application with real JWT verification against a local key. With `probes`, routes that exist only in tests
 * exercise the guards and the error mapping before the real routes exist.
 */
export async function createHarness(options: { probes?: boolean; pingFails?: boolean } = {}) {
  const keys = await createTestKeys();
  const logLines: string[] = [];
  // The key resolver can be made to fail like a JWKS download that does not work (see failKeys).
  let keyFailure: unknown = null;
  const getKey: JWTVerifyGetKey = async (header, token) => {
    if (keyFailure !== null) throw keyFailure as Error;
    return await keys.getKey(header, token);
  };
  let draining = false;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logLines.push(chunk.toString("utf8"));
      callback();
    },
  });
  const auth: AuthOptions = { issuer: ISSUER, audience: AUDIENCE, getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization" };
  const app = buildApp({
    logger: createLogger("info", sink),
    auth,
    health: { ping: () => (options.pingFails ? Promise.reject(new Error("database is down")) : Promise.resolve()), isDraining: () => draining },
  });
  if (options.probes) {
    const onRequest = authenticate(auth);
    app.get("/_probe/whoami", { onRequest }, (request) => ({ userId: requireAuth(request).userId }));
    app.get("/_probe/tenant-admin", { onRequest }, (request) => ({ tenantId: requireTenantAdmin(request) }));
    app.get("/_probe/not-ready", { onRequest }, () => {
      throw new TenantNotReady(TENANT_A);
    });
    app.get("/_probe/not-found", { onRequest }, () => {
      throw new NotFound("entry_not_found", "No such entry");
    });
    app.get("/_probe/invalid", { onRequest }, () => {
      throw new ValidationFailed([{ field: "limit", message: "must be at most 100" }]);
    });
    app.get("/_probe/boom", { onRequest }, () => {
      throw new Error("something unexpected");
    });
  }
  await app.ready();

  /** Authorization header with a token of the given claims. */
  async function bearer(tokenOptions?: Parameters<typeof keys.sign>[0]) {
    return { authorization: `Bearer ${await keys.sign(tokenOptions)}` };
  }

  return {
    app,
    keys,
    logLines,
    bearer,
    /** From now on the key resolver rejects with this error; null makes it work again. */
    failKeys: (error: unknown): void => {
      keyFailure = error;
    },
    /** Acts as if the process got SIGTERM and is in the drain delay (or runs normally again). */
    setDraining: (value: boolean): void => {
      draining = value;
    },
  };
}
