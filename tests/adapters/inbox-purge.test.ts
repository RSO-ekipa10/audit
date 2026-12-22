import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboxPurge, inboxKeepMs } from "../../src/adapters/inbox-purge.js";
import { TENANT_A, cloudEvent, createCore, eventId, tenantCreated } from "../support/harness.js";

const DAY = 24 * 3_600_000;
const HOUR = 3_600_000;

describe("the purge of the inbox", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** Lets the purge that a timer or start() began finish. */
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it("keeps an id a day longer than the streams keep the event", () => {
    expect(inboxKeepMs(30)).toBe(31 * DAY);
    expect(inboxKeepMs(1)).toBe(2 * DAY);
  });

  it("forgets what is older than that at start and once an hour, and an event that comes again after all adds no entry", async () => {
    const core = createCore();
    await core.record(tenantCreated(TENANT_A));
    core.clock.advanceMs(HOUR / 2);
    await core.record(cloudEvent({ id: eventId(2) }));
    const purge = new InboxPurge({ ...core.deps, keepMs: inboxKeepMs(30) });
    const forgotten = () => core.events.lines.filter((line) => line.message?.startsWith("Forgot")).map((line) => line.fields);

    // The first event is exactly 31 days old: still kept.
    core.clock.advanceMs(31 * DAY - HOUR / 2);
    purge.start();
    await settle();
    expect(forgotten()).toEqual([]);

    core.clock.advanceMs(HOUR);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(forgotten()).toEqual([{ purged: 2 }]);

    await core.record(cloudEvent({ id: eventId(2) }));
    expect((await core.useCases.listEntries(TENANT_A, {})).items.map((entry) => entry.seq)).toEqual([2, 1]);
    expect(core.events.lines.at(-1)).toMatchObject({ level: "warn", message: expect.stringContaining("in the log already") });
    await purge.stop();
  });

  it("logs a purge that fails and tries again an hour later", async () => {
    const { deps, events } = createCore();
    let calls = 0;
    const store = { purgeInbox: () => (++calls === 1 ? Promise.reject(new Error("database is down")) : Promise.resolve(3)) };
    const purge = new InboxPurge({ ...deps, store, keepMs: DAY });
    purge.start();
    await settle();
    expect(events.lines).toEqual([expect.objectContaining({ level: "warn", message: expect.stringContaining("trying again later") })]);

    await vi.advanceTimersByTimeAsync(HOUR);
    expect(events.lines.at(-1)).toMatchObject({ level: "info", fields: { purged: 3 } });
    await purge.stop();
  });

  it("ends with the purge in progress done, and starts no other, however often it was started", async () => {
    const { deps } = createCore();
    let calls = 0;
    let finish: (purged: number) => void = () => undefined;
    const store = { purgeInbox: () => ((calls += 1), new Promise<number>((resolve) => (finish = resolve))) };
    const purge = new InboxPurge({ ...deps, store, keepMs: DAY });
    purge.start();
    purge.start();
    await settle();

    let stopped = false;
    const stopping = purge.stop().then(() => (stopped = true));
    await settle();
    expect(stopped).toBe(false);
    finish(0);
    await stopping;
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(calls).toBe(1);
  });
});
