import type { Logger } from "../../usecases/ports.js";

/** The waits before each look, the first counted from the start: after 30 s, 2 min and 10 min. */
const WAITS_MS: readonly number[] = [30_000, 90_000, 480_000];
/** The wait after a look that failed (the database was away, a table in use for too long); it doubles with each further one. */
const RETRY_MS = 30_000;
/** As many tries of one look in a row fail before it is given up: something that time does not mend. */
const TRIES = 5;

/**
 * Runs the migrations a few times more after the start. While an update goes on, the version before still handles events,
 * and may give a new tenant its schema with the files it knows, after this version has looked through all schemas. Until
 * the next look the work of that tenant fails; without one it would until the next start.
 */
export class SchemaRecheck {
  private readonly stopping = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private looking: Promise<void> = Promise.resolve();
  private done = 0;
  private failed = 0;

  /** `migrate` ends early once its signal is aborted, and works on a connection that has time limits. */
  constructor(
    private readonly migrate: (signal: AbortSignal) => Promise<unknown>,
    private readonly logger: Logger,
  ) {}

  start(): void {
    this.plan(WAITS_MS[0]);
  }

  /** No look begins any more, and one that is under way ends after the schema it is at. */
  cancel(): void {
    this.stopping.abort();
    clearTimeout(this.timer);
  }

  /** cancel(), and the end of the look under way. */
  async stop(): Promise<void> {
    this.cancel();
    await this.looking;
  }

  private plan(waitMs: number | undefined): void {
    if (this.stopping.signal.aborted || waitMs === undefined) return;
    this.timer = setTimeout(() => {
      this.looking = this.look();
    }, waitMs);
  }

  private async look(): Promise<void> {
    try {
      await this.migrate(this.stopping.signal);
      this.failed = 0;
      this.done += 1;
      this.plan(WAITS_MS[this.done]);
    } catch (error) {
      this.failed += 1;
      if (this.failed === TRIES) {
        this.logger.error({ err: error }, "The schemas cannot be looked through again: a tenant made during the update may lack tables or columns");
        return;
      }
      this.logger.warn({ err: error, attempt: this.failed }, "The schemas could not be looked through again; trying once more");
      this.plan(RETRY_MS * 2 ** (this.failed - 1));
    }
  }
}
