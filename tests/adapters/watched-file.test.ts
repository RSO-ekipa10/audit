import { readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WatchedFile } from "../../src/adapters/config/watched-file.js";
import type { WatchedFileOptions } from "../../src/adapters/config/watched-file.js";
import { eventually } from "../support/eventually.js";
import { RecordingLogger } from "../support/harness.js";
import { mountedDirectory } from "../support/mounted-directory.js";

const HOUR = 3_600_000;

describe("WatchedFile", () => {
  let mounted: Awaited<ReturnType<typeof mountedDirectory>>;
  let watched: WatchedFile | null = null;

  beforeEach(async () => {
    mounted = await mountedDirectory();
  });
  afterEach(async () => {
    watched?.stop();
    watched = null;
    await rm(mounted.dir, { recursive: true, force: true });
  });

  /** A watcher of settings.json that reads only when told to, unless `options` say otherwise. */
  function watcher(options: Partial<WatchedFileOptions> = {}) {
    const logger = new RecordingLogger();
    const texts: (string | null)[] = [];
    watched = new WatchedFile({
      path: join(mounted.dir, "settings.json"),
      name: "settings",
      pollMs: HOUR,
      debounceMs: HOUR,
      logger,
      onText: (text) => {
        texts.push(text);
        return text !== "no change";
      },
      ...options,
    });
    return { file: watched, path: join(mounted.dir, "settings.json"), logger, texts };
  }

  it("reads nothing without a path", async () => {
    const { file, texts } = watcher({ path: null });
    await file.start();

    await expect(file.reload()).resolves.toBe(false);
    expect(texts).toEqual([]);
  });

  it("passes on each new text once, and null for a file that is not there", async () => {
    const { file, path, texts } = watcher();
    await file.start();
    await file.reload();
    await writeFile(path, "one");
    await expect(file.reload()).resolves.toBe(true);
    await expect(file.reload()).resolves.toBe(false);
    await writeFile(path, "no change");
    await expect(file.reload()).resolves.toBe(false);
    await unlink(path);
    await file.reload();

    expect(texts).toEqual([null, "one", "no change", null]);
  });

  it("says once that a file cannot be read, however often it tries, and reads it again when it can", async () => {
    let failure: string | null = "EACCES";
    const { file, path, logger, texts } = watcher({
      readFile: (name) => (failure === null ? readFile(name, "utf8") : Promise.reject(Object.assign(new Error("not now"), { code: failure }))),
    });
    await writeFile(path, "one");
    await file.start();
    await file.reload();
    failure = "EIO";
    await expect(file.reload()).resolves.toBe(false);
    expect(logger.lines.map(({ level, message }) => [level, message])).toEqual(Array(2).fill(["warn", "The file of the settings cannot be read; what it said last stays"]));
    expect(texts).toEqual([]);

    failure = null;
    await expect(file.reload()).resolves.toBe(true);
    failure = "EIO";
    await file.reload();
    expect(texts).toEqual(["one"]);
    expect(logger.lines).toHaveLength(3);
  });

  it("follows every update of a mounted ConfigMap by the watch alone", async () => {
    await mounted.swap({ "settings.json": "one" });
    const { file, texts } = watcher({ debounceMs: 5 });
    await file.start();

    // A watch of the file itself would see the first one, which removes that file, and none after it.
    for (const text of ["two", "three", "four"]) {
      await mounted.swap({ "settings.json": text });
      await eventually(() => texts.at(-1) === text, 3000);
    }
  });

  it("follows it by the poll alone", async () => {
    await mounted.swap({ "settings.json": "one" });
    const { file, texts } = watcher({ pollMs: 20 });
    await file.start();

    await mounted.swap({ "settings.json": "two" });

    await eventually(() => texts.at(-1) === "two");
  });

  it("still polls when the directory cannot be watched", async () => {
    const { file, logger, texts } = watcher({ path: join(mounted.dir, "later", "settings.json"), pollMs: 20, readFile: () => Promise.resolve("one") });
    await file.start();

    expect(texts).toEqual(["one"]);
    expect(logger.lines).toEqual([expect.objectContaining({ level: "warn", message: "The settings cannot be watched; only the poll reads it" })]);
  });

  it("can be stopped twice, and without a start", () => {
    const { file } = watcher();
    file.stop();
    file.stop();
  });
});
