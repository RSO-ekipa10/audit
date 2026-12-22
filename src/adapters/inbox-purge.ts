import type { Clock, Logger, Store } from "../usecases/ports.js";

const DAY_MS = 24 * 3_600_000;

/**
 * How long the inbox remembers a handled event: for as long as its stream can deliver it again, since a durable consumer
 * made anew starts at the stream's first message, and a day more for clocks that differ.
 */
export const inboxKeepMs = (streamMaxAgeDays: number): number => (streamMaxAgeDays + 1) * DAY_MS;

export interface InboxPurgeOptions {
  store: Pick<Store, "purgeInbox">;
  clock: Clock;
  logger: Logger;
  /** How long a handled event is remembered (inboxKeepMs). */
  keepMs: number;
  /** The time between two purges; an hour when not given. */
  everyMs?: number;
}

/**
 * Keeps the inbox from growing for ever: forgets the old events at start and then once an hour. The log is not touched,
 * and its unique event ids still refuse a second entry if an event came again after all. A purge that fails is logged
 * and left to the next one; several Pods may purge at once.
 */
export class InboxPurge {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> = Promise.resolve();

  constructor(private readonly options: InboxPurgeOptions) {}

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => this.run(), this.options.everyMs ?? 3_600_000);
    this.run();
  }

  /** No further purge; waits for the one in progress. */
  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  private run(): void {
    this.running = this.running.then(() => this.purge());
  }

  private async purge(): Promise<void> {
    const { store, clock, logger, keepMs } = this.options;
    try {
      const purged = await store.purgeInbox(new Date(clock.now().getTime() - keepMs));
      if (purged > 0) logger.info({ purged }, "Forgot handled events that no stream can deliver again");
    } catch (error) {
      logger.warn({ err: error }, "Could not purge the inbox; trying again later");
    }
  }
}
