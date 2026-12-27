import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Logger } from "../../usecases/ports.js";

export interface WatchedFileOptions {
  /** The mounted file; null: nothing is watched and nothing is ever read. */
  path: string | null;
  /** What the log lines call it, e.g. "runtime configuration". */
  name: string;
  /** The file is read this often whatever the watch says. */
  pollMs: number;
  logger: Logger;
  /** Gets the text of the first read and then every other text (null: there is no file); true when that changed something. */
  onText: (text: string | null) => boolean;
  /** For the tests. */
  readFile?: (path: string) => Promise<string>;
  /** Watch events are gathered this long before one read. */
  debounceMs?: number;
}

/**
 * A file the chart mounts from a ConfigMap, read at start and again whenever it changes, without a restart.
 * An update of a ConfigMap volume swaps a link ("..data") inside the mounted directory; the file itself never "changes".
 * So the directory is watched (any event there means a read), and the file is polled as well, because a watch can miss
 * an update. A subPath mount is never updated at all, so the chart does not use one.
 */
export class WatchedFile {
  /** The text of the last read (null: no file); undefined before the first. */
  private lastText: string | null | undefined = undefined;
  /** Why the last read failed: the poll repeats it, the log does not. */
  private failure: string | null = null;
  private watcher: FSWatcher | null = null;
  private poll: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private reading: Promise<boolean> = Promise.resolve(false);

  constructor(private readonly options: WatchedFileOptions) {}

  /** Reads the file once, then watches its directory and polls. Never rejects. */
  async start(): Promise<void> {
    const { path, name, logger } = this.options;
    if (path === null) return;
    await this.reload();
    try {
      this.watcher = watch(dirname(path), { persistent: false }, () => this.readSoon());
      this.watcher.on("error", (error) => logger.warn({ err: error }, `Watching the ${name} failed; the poll goes on`));
    } catch (error) {
      logger.warn({ err: error }, `The ${name} cannot be watched; only the poll reads it`);
    }
    this.poll = setInterval(() => void this.reload(), this.options.pollMs);
    this.poll.unref();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.poll) clearInterval(this.poll);
    if (this.debounce) clearTimeout(this.debounce);
    this.poll = null;
    this.debounce = null;
  }

  /** Reads the file now; true when `onText` changed something. Reads take turns. */
  reload(): Promise<boolean> {
    this.reading = this.reading.then(() => this.read());
    return this.reading;
  }

  private readSoon(): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.reload();
    }, this.options.debounceMs ?? 100);
    this.debounce.unref();
  }

  private async read(): Promise<boolean> {
    const { path, name, logger, onText } = this.options;
    if (path === null) return false;
    let text: string | null;
    try {
      text = await (this.options.readFile ?? ((file) => readFile(file, "utf8")))(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? String(error);
      if (code !== "ENOENT") {
        if (code !== this.failure) logger.warn({ err: error }, `The file of the ${name} cannot be read; what it said last stays`);
        this.failure = code;
        return false;
      }
      text = null;
    }
    this.failure = null;
    if (text === this.lastText) return false;
    this.lastText = text;
    return onText(text);
  }
}
