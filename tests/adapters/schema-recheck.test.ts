import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SchemaRecheck } from "../../src/adapters/postgres/schema-recheck.js";
import { RecordingLogger } from "../support/harness.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

describe("the SchemaRecheck", () => {
  /** When each look began, counted from the start. */
  let looks: number[];
  let started: number;
  let logger: RecordingLogger;
  const look = () => {
    looks.push(Date.now() - started);
    return Promise.resolve();
  };
  const failing = (times: number) => () => look().then(() => (looks.length <= times ? Promise.reject(new Error("canceling statement due to lock timeout")) : undefined));
  const levels = () => logger.lines.map(({ level }) => level);
  beforeEach(() => {
    vi.useFakeTimers();
    started = Date.now();
    looks = [];
    logger = new RecordingLogger();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("looks after 30 s, 2 min and 10 min, and never again", async () => {
    new SchemaRecheck(look, logger).start();

    await vi.advanceTimersByTimeAsync(DAY);

    expect(looks).toEqual([30 * SECOND, 2 * MINUTE, 10 * MINUTE]);
    expect(logger.lines).toEqual([]);
  });

  it("makes up for a look that failed, waits longer each time, and says why", async () => {
    new SchemaRecheck(failing(2), logger).start();

    await vi.advanceTimersByTimeAsync(DAY);

    expect(looks).toEqual([30 * SECOND, 60 * SECOND, 2 * MINUTE, 3.5 * MINUTE, 11.5 * MINUTE]);
    expect(levels()).toEqual(["warn", "warn"]);
    expect(logger.lines[0]?.fields).toMatchObject({ err: { message: "canceling statement due to lock timeout" }, attempt: 1 });
  });

  it("gives up what fails five times in a row, with an error", async () => {
    new SchemaRecheck(failing(Infinity), logger).start();

    await vi.advanceTimersByTimeAsync(DAY);

    expect(looks).toEqual([0.5, 1, 2, 4, 8].map((minutes) => minutes * MINUTE));
    expect(levels()).toEqual(["warn", "warn", "warn", "warn", "error"]);
  });

  it("tells a look under way to end when it is cancelled, begins no other, and waits for it at the stop", async () => {
    let finish = (): void => undefined;
    let told = false;
    const recheck = new SchemaRecheck((signal) => {
      signal.addEventListener("abort", () => (told = true));
      return look().then(() => new Promise<void>((resolve) => (finish = resolve)));
    }, logger);
    recheck.start();
    await vi.advanceTimersByTimeAsync(30 * SECOND);

    recheck.cancel();
    expect(told).toBe(true);
    let stopped = false;
    const stopping = recheck.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    await vi.advanceTimersByTimeAsync(DAY);

    expect(looks).toEqual([30 * SECOND]);
  });

  it("does nothing at all when it is cancelled before the first look", async () => {
    const recheck = new SchemaRecheck(look, logger);
    recheck.start();
    recheck.cancel();

    await vi.advanceTimersByTimeAsync(DAY);

    expect(looks).toEqual([]);
    await recheck.stop();
  });
});
