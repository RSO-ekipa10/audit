import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_TIMEOUT_MS, createShutdown, exitWhileStarting, registerShutdownSignals } from "../src/shutdown.js";
import type { ShutdownSteps } from "../src/shutdown.js";
import { RecordingLogger } from "./support/harness.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** A shutdown over steps that note their name; `failAt` and `hangAt` make one step reject or never end. */
function setup(options: { delayMs?: number; timeoutMs?: number; failAt?: keyof ShutdownSteps; hangAt?: keyof ShutdownSteps } = {}) {
  const calls: string[] = [];
  const logger = new RecordingLogger();
  const exits: number[] = [];
  const step = (name: keyof ShutdownSteps) => (): Promise<void> => {
    calls.push(name);
    if (options.failAt === name) return Promise.reject(new Error(`${name} failed`));
    if (options.hangAt === name) return new Promise<void>(() => undefined);
    return Promise.resolve();
  };
  const steps: ShutdownSteps = {
    drain: () => {
      calls.push("drain");
    },
    closeServer: step("closeServer"),
    stopConsumers: step("stopConsumers"),
    closeDatabase: step("closeDatabase"),
    stopTracing: step("stopTracing"),
  };
  const shutdown = createShutdown(steps, { logger, delayMs: options.delayMs ?? 0, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }), exit: (code) => exits.push(code) });
  return { shutdown, calls, logger, exits };
}

describe("createShutdown", () => {
  it("drains first, then stops the server, the consumers, the pool and the tracing, in that order, and exits with 0", async () => {
    const { shutdown, calls, exits, logger } = setup();
    await shutdown("SIGTERM");
    expect(calls).toEqual(["drain", "closeServer", "stopConsumers", "closeDatabase", "stopTracing"]);
    expect(exits).toEqual([0]);
    expect(logger.lines.map((line) => line.message)).toEqual(["Shutting down: the readiness probe now answers 503", "Stopped"]);
  });

  it("keeps serving for the drain delay before it closes anything", async () => {
    const { shutdown, calls, exits } = setup({ delayMs: 5000 });
    const done = shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toEqual(["drain"]);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(calls).toEqual(["drain", "closeServer", "stopConsumers", "closeDatabase", "stopTracing"]);
    expect(exits).toEqual([0]);
  });

  it("ignores a second signal", async () => {
    const { shutdown, calls, exits } = setup();
    await shutdown("SIGTERM");
    await shutdown("SIGINT");
    expect(calls.filter((call) => call === "drain")).toHaveLength(1);
    expect(exits).toEqual([0]);
  });

  it("exits with 1 when a step fails, and runs none of the steps after it", async () => {
    const { shutdown, calls, exits, logger } = setup({ failAt: "stopConsumers" });
    await shutdown("SIGTERM");
    expect(calls).toEqual(["drain", "closeServer", "stopConsumers"]);
    expect(exits).toEqual([1]);
    expect(logger.lines.at(-1)).toMatchObject({ level: "error", message: "Shutdown failed" });
  });

  it("exits with 1 when the steps take longer than the delay plus the timeout", async () => {
    const { shutdown, exits, logger } = setup({ delayMs: 1000, hangAt: "closeServer" });
    void shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(1000 + SHUTDOWN_TIMEOUT_MS - 1);
    expect(exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(exits).toEqual([1]);
    expect(logger.lines.at(-1)?.message).toBe("Shutdown took too long; exiting");
  });

  it("takes the timeout from its options", async () => {
    const { shutdown, exits } = setup({ timeoutMs: 100, hangAt: "closeDatabase" });
    void shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(100);
    expect(exits).toEqual([1]);
  });
});

describe("registerShutdownSignals", () => {
  it("runs one shutdown, and still listens to a second signal, which would end the process in the middle of it", async () => {
    const signals = new EventEmitter();
    const { shutdown, calls, exits } = setup({ delayMs: 5000 });
    registerShutdownSignals(signals, shutdown);

    // emit is false when nobody listens: Node then does what it does without a handler and ends the process.
    expect(signals.emit("SIGTERM")).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect([signals.emit("SIGTERM"), signals.emit("SIGINT")]).toEqual([true, true]);
    await vi.advanceTimersByTimeAsync(4000);

    expect(calls).toEqual(["drain", "closeServer", "stopConsumers", "closeDatabase", "stopTracing"]);
    expect(exits).toEqual([0]);
  });
});

describe("exitWhileStarting", () => {
  it.each(["SIGTERM", "SIGINT"])("ends the process at once on %s", (signal) => {
    const signals = new EventEmitter();
    const exit = vi.fn();
    exitWhileStarting(signals, new RecordingLogger(), exit);

    signals.emit(signal);

    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("leaves the signals to the shutdown once the service has started", () => {
    const signals = new EventEmitter();
    const exit = vi.fn();
    const shutdown = vi.fn(() => Promise.resolve());

    const started = exitWhileStarting(signals, new RecordingLogger(), exit);
    registerShutdownSignals(signals, shutdown);
    started();
    signals.emit("SIGTERM");

    expect(exit).not.toHaveBeenCalled();
    expect(shutdown.mock.calls).toEqual([["SIGTERM"]]);
    expect([signals.listenerCount("SIGTERM"), signals.listenerCount("SIGINT")]).toEqual([1, 1]);
  });
});
