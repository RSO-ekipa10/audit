import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { TENANT_A, createHarness } from "./support/harness.js";

function lines() {
  const written: string[] = [];
  const logger = createLogger("info", "c0ffee", new Writable({ write: (chunk: Buffer, _encoding, done) => (written.push(chunk.toString("utf8")), done()) }));
  return { logger, last: () => JSON.parse(written.at(-1) ?? "null") as Record<string, unknown> };
}

describe("the logger", () => {
  it("names the service and its version in every line", () => {
    const { logger, last } = lines();
    logger.child({ correlationId: "corr-1" }).info("hello");
    expect(last()).toMatchObject({ service: "audit", version: "c0ffee", correlationId: "corr-1", msg: "hello" });
  });

  it("logs the error of an idle connection without the client the pool hangs on it", () => {
    const { logger, last } = lines();
    logger.error({ err: Object.assign(new Error("terminating connection"), { code: "57P01", client: { user: "audit", secretKey: 4711 } }) }, "An idle database connection failed");

    expect(last()).toMatchObject({ err: { type: "Error", message: "terminating connection", code: "57P01", stack: expect.any(String) } });
    expect(JSON.stringify(last())).not.toContain("4711");
  });

  it("logs a request that Node cannot parse without its bytes, which hold the token", async () => {
    const { app, bearer, logLines } = await createHarness({ logLevel: "trace" });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { authorization } = await bearer({ roles: ["tenant-admin"], organization: [TENANT_A] });
    const socket = connect((app.server.address() as AddressInfo).port, "127.0.0.1");
    let answer = "";
    socket.setEncoding("utf8").on("data", (chunk: string) => (answer += chunk));
    socket.write(`GET /v1/audit HTTP/1.1\r\nAuthorization: ${authorization}\r\nno header\r\n\r\n`);
    await once(socket, "close");
    await app.close();

    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    const refused = logLines.filter((line) => line.includes('"client error"'));
    expect(refused).toHaveLength(1);
    expect(JSON.parse(refused[0] ?? "")).toMatchObject({ err: { code: "HPE_INVALID_HEADER_TOKEN" } });
    const token = authorization.slice("Bearer ".length, "Bearer ".length + 16);
    for (const form of [token, [...Buffer.from(token)].join(",")]) expect(logLines.join("")).not.toContain(form);
  });

  it("logs a thrown value that is no error as it is", () => {
    const { logger, last } = lines();
    logger.warn({ err: "broken" }, "odd");
    expect(last()).toMatchObject({ err: "broken" });
  });
});
