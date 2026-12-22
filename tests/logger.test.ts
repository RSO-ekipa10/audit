import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";

function lines() {
  const written: string[] = [];
  const logger = createLogger("info", new Writable({ write: (chunk: Buffer, _encoding, done) => (written.push(chunk.toString("utf8")), done()) }));
  return { logger, last: () => JSON.parse(written.at(-1) ?? "null") as Record<string, unknown> };
}

describe("the logger", () => {
  it("logs the error of an idle connection without the client the pool hangs on it", () => {
    const { logger, last } = lines();
    logger.error({ err: Object.assign(new Error("terminating connection"), { code: "57P01", client: { user: "audit", secretKey: 4711 } }) }, "An idle database connection failed");

    expect(last()).toMatchObject({ err: { type: "Error", message: "terminating connection", code: "57P01", stack: expect.any(String) } });
    expect(JSON.stringify(last())).not.toContain("4711");
  });

  it("logs a thrown value that is no error as it is", () => {
    const { logger, last } = lines();
    logger.warn({ err: "broken" }, "odd");
    expect(last()).toMatchObject({ err: "broken" });
  });
});
