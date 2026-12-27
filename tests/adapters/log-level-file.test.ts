import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { logLevelFile } from "../../src/adapters/config/log-level-file.js";
import type { WatchedFile } from "../../src/adapters/config/watched-file.js";
import { LOG_LEVELS } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { eventually } from "../support/eventually.js";
import { mountedDirectory } from "../support/mounted-directory.js";

const HOUR = 3_600_000;

describe("the log level from the mounted file", () => {
  let mounted: Awaited<ReturnType<typeof mountedDirectory>>;
  let file: WatchedFile | null = null;

  beforeEach(async () => {
    mounted = await mountedDirectory();
  });
  afterEach(async () => {
    file?.stop();
    file = null;
    await rm(mounted.dir, { recursive: true, force: true });
  });

  /** The service's own logger, started at `info`, with a file that is read only when told to. */
  function follow(path: string | null = join(mounted.dir, "runtime.json"), pollMs = HOUR) {
    const lines: Record<string, unknown>[] = [];
    const logger = createLogger("info", "test", { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) });
    file = logLevelFile({ path, pollMs, logger, levels: LOG_LEVELS });
    return { file, logger, problems: () => lines.map((line) => line["problem"]).filter(Boolean), messages: () => lines.map((line) => line["msg"]) };
  }
  const say = (content: unknown): Promise<void> => mounted.swap({ "runtime.json": typeof content === "string" ? content : JSON.stringify(content) });

  it("counts from the start on, and for the loggers of the requests that come after a change", async () => {
    await say({ LOG_LEVEL: "warn" });
    const { file, logger, messages } = follow();
    await file.start();
    expect(logger.level).toBe("warn");

    await say({ LOG_LEVEL: "debug" });
    await file.reload();
    logger.child({ reqId: "r-1" }).debug("a detail");
    expect(messages()).toContain("a detail");
  });

  it("follows an update of the mounted ConfigMap by itself", async () => {
    await say({ LOG_LEVEL: "info" });
    const { file, logger } = follow(join(mounted.dir, "runtime.json"), 50);
    await file.start();

    await say({ LOG_LEVEL: "trace" });
    await eventually(() => logger.level === "trace");
  });

  it("is that of the start without a path, without the file and without the key", async () => {
    const without = follow(null);
    await without.file.start();
    expect(without.logger.level).toBe("info");

    const { file, logger, problems } = follow();
    await file.start();
    expect(logger.level).toBe("info");
    await say({ LOG_LEVEL: "error" });
    await file.reload();
    expect(logger.level).toBe("error");
    await say({});
    await file.reload();
    expect(logger.level).toBe("info");
    expect(problems()).toEqual([]);
  });

  it.each<[string, unknown, string]>([
    ["a level that does not exist", { LOG_LEVEL: "loud" }, "LOG_LEVEL must be one of: fatal, error, warn, info, debug, trace, silent"],
    ["no text", { LOG_LEVEL: 20 }, "LOG_LEVEL must be one of: fatal, error, warn, info, debug, trace, silent"],
    ["no JSON", "{LOG_LEVEL", "the file is no valid JSON"],
    ["no object", ["debug"], "the file must hold one JSON object"],
  ])("stays the last good one with %s, and the log says so", async (_case, content, problem) => {
    await say({ LOG_LEVEL: "debug" });
    const { file, logger, problems } = follow();
    await file.start();

    await say(content);
    await file.reload();
    expect(logger.level).toBe("debug");
    expect(problems()).toEqual([problem]);
  });

  it("names a key that does not exist, and takes the rest", async () => {
    await say({ LOGLEVEL: "debug", LOG_LEVEL: "warn" });
    const { file, logger, problems } = follow();
    await file.start();
    expect(logger.level).toBe("warn");
    expect(problems()).toEqual(["LOGLEVEL is no runtime key"]);
  });
});
