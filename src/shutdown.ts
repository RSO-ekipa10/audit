import type { Logger } from "./usecases/ports.js";

/** The longest that closing the server, the consumers and the pool may take, counted after the drain delay. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

/** What a shutdown does, step by step. The composition root passes the real steps, the tests pass fakes. */
export interface ShutdownSteps {
  /** From now on readiness answers 503 and no look through the schemas begins; requests are still served. */
  drain(): void;
  /** Stops accepting requests and finishes the ones in flight. */
  closeServer(): Promise<void>;
  /** Stops what works without a request: the consumers, each once it has acked or naked its message, and the inbox purge. */
  stopConsumers(): Promise<void>;
  /** Ends the last work on the schemas and the database pool, if there is one. */
  closeDatabase(): Promise<void>;
  /** Sends the traces of all of the above, for a limited time. */
  stopTracing(): Promise<void>;
}

export interface ShutdownOptions {
  logger: Logger;
  /** How long the service keeps working after readiness turned 503, so the load balancer stops sending requests. */
  delayMs: number;
  /** Hard limit for the steps after the delay; past it the process exits with 1. Default SHUTDOWN_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Ends the process; process.exit in production. */
  exit: (code: number) => void;
}

/**
 * Graceful shutdown on SIGTERM (Kubernetes) or SIGINT (a terminal), in two parts. The drain: readiness answers 503 at
 * once and the service keeps working for `delayMs`, because the load balancer needs a moment to stop sending requests
 * (without it, requests that arrive while the server closes fail with 502). Then the steps, one after the other: stop
 * accepting requests, finish the ones in flight, stop the consumers, close the pool, send the last traces. A timer
 * started with the drain exits with 1 when all of it takes longer than `delayMs` plus `timeoutMs`, and it never keeps the
 * process alive. A failing step exits with 1 as well and the steps after it do not run. A second signal changes nothing.
 *
 * The dependencies come in as arguments, so the order and the timing can be tested with fake timers.
 */
export function createShutdown(steps: ShutdownSteps, options: ShutdownOptions): (signal: string) => Promise<void> {
  const { logger, delayMs, exit } = options;
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  let started = false;

  return async (signal) => {
    if (started) return;
    started = true;
    steps.drain();
    logger.info({ signal, delayMs }, "Shutting down: the readiness probe now answers 503");
    const hardExit = setTimeout(() => {
      logger.error({}, "Shutdown took too long; exiting");
      exit(1);
    }, delayMs + timeoutMs);
    hardExit.unref();
    try {
      if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      await steps.closeServer();
      await steps.stopConsumers();
      await steps.closeDatabase();
      await steps.stopTracing();
      logger.info({}, "Stopped");
      clearTimeout(hardExit);
      exit(0);
    } catch (error) {
      logger.error({ err: error }, "Shutdown failed");
      clearTimeout(hardExit);
      exit(1);
    }
  };
}

/** The part of `process` that delivers signals; an EventEmitter in the tests. */
export interface SignalSource {
  on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown;
}

export interface StartingSignalSource extends SignalSource {
  off(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown;
}

/**
 * Runs the shutdown on SIGTERM and SIGINT. `on`, not `once`: after a `once` listener has run, a second signal finds
 * none and Node ends the process at once, in the middle of the shutdown, which ignores the repeat itself.
 */
export function registerShutdownSignals(source: SignalSource, shutdown: (signal: string) => Promise<void>): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) source.on(signal, () => void shutdown(signal));
}

/**
 * Until there is a shutdown to run: a signal ends the process at once. Node is process 1 in the container, and the kernel
 * drops a signal that process 1 has no listener for, so a stop during a long wait for the database lasted until the SIGKILL.
 * Returns what takes the listeners away again.
 */
export function exitWhileStarting(source: StartingSignalSource, logger: Logger, exit: (code: number) => void): () => void {
  const stop = (signal: string): void => {
    logger.info({ signal }, "Stopped before the start was over");
    exit(0);
  };
  const listeners = (["SIGTERM", "SIGINT"] as const).map((signal) => ({ signal, listener: () => stop(signal) }));
  for (const { signal, listener } of listeners) source.on(signal, listener);
  return () => {
    for (const { signal, listener } of listeners) source.off(signal, listener);
  };
}
