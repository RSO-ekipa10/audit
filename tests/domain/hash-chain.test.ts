import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildEntry } from "../../src/domain/audit-entry.js";
import type { AuditEntry, ChainHead } from "../../src/domain/audit-entry.js";
import { ChainVerifier, GENESIS_HASH, canonicalEntry, computeHash, findBreak, verifyChain } from "../../src/domain/hash-chain.js";
import { EVENT_TIME, MARKET_ID, TENANT_A, eventId, receivedEvent } from "../support/harness.js";

/** A log of `count` entries, appended the way the consumer does it. */
function chain(count: number): AuditEntry[] {
  const entries: AuditEntry[] = [];
  let head: ChainHead | null = null;
  for (let n = 1; n <= count; n += 1) {
    const at = EVENT_TIME.getTime() + n * 1000;
    const event = receivedEvent({
      id: eventId(n),
      type: n % 2 === 0 ? "si.chance.payments.DepositSucceeded.v1" : "si.chance.markets.MarketOpened.v1",
      time: new Date(at).toISOString(),
      data: { marketId: MARKET_ID, userId: `user-${n}`, n },
    });
    const entry = buildEntry(event, new Date(at + 40), head);
    entries.push(entry);
    head = { seq: entry.seq, hash: entry.hash };
  }
  return entries;
}

/** A forger who changes an entry and recomputes its own hash too. */
const reseal = (entry: AuditEntry, changes: Partial<AuditEntry>): AuditEntry => {
  const changed = { ...entry, ...changes };
  return { ...changed, hash: computeHash(changed) };
};

/** Replaces entry `index` of a fresh log of `count` with what `change` makes of it. */
const tampered = (count: number, index: number, change: (entry: AuditEntry) => AuditEntry) => chain(count).map((entry, at) => (at === index ? change(entry) : entry));

describe("the worked example of contracts/README.md", () => {
  // Read from the contract, so the page and the code cannot drift apart.
  const readme = readFileSync(new URL("../../contracts/README.md", import.meta.url), "utf8");
  const text = /^(\{"actor".*\})$/m.exec(readme)?.[1] ?? "";
  const digest = /hashes to `([0-9a-f]{64})`/.exec(readme)?.[1] ?? "";
  const entry = {
    seq: 1,
    prevHash: GENESIS_HASH,
    eventId: "018f3c1e-7a00-7000-8000-00000000e001",
    eventType: "si.chance.tenants.TenantCreated.v1",
    source: "/chance/tenants",
    subject: TENANT_A,
    actor: null,
    occurredAt: new Date("2026-11-01T09:00:00Z"),
    correlationId: "corr-1",
    causationId: "req-1",
    payload: { tenantId: TENANT_A, slug: "acme", name: "Acme", createdAt: "2026-11-01T09:00:00.000Z" },
  };

  it("has the canonical text the page shows", () => {
    expect(text).not.toBe("");
    expect(canonicalEntry(entry)).toBe(text);
  });

  it("has the hash the page shows, which plain SHA-256 over 32 zero bytes and the text gives too", () => {
    expect(computeHash(entry)).toBe(digest);
    expect(createHash("sha256").update(Buffer.alloc(32)).update(text, "utf8").digest("hex")).toBe(digest);
  });

  it("does not depend on the payload's key order", () => {
    expect(computeHash({ ...entry, payload: { createdAt: "2026-11-01T09:00:00.000Z", name: "Acme", tenantId: TENANT_A, slug: "acme" } })).toBe(digest);
  });
});

describe("the hash rule", () => {
  it("starts from 64 zero digits", () => {
    expect(GENESIS_HASH).toBe("0".repeat(64));
  });

  it("writes the time as UTC with milliseconds, whatever offset the event used", () => {
    const event = receivedEvent({ time: "2026-11-01T11:00:00+01:00" });
    expect(buildEntry(event, EVENT_TIME, null).occurredAt.toISOString()).toBe("2026-11-01T10:00:00.000Z");
  });

  it("refuses a previous hash that is not 64 lower-case hex digits", () => {
    const entry = chain(1)[0] as AuditEntry;
    for (const prevHash of ["", "zz".repeat(32), "AB".repeat(32), "ab".repeat(31), "ab".repeat(33)]) {
      expect(() => computeHash({ ...entry, prevHash })).toThrow("64 lower-case hex digits");
    }
  });
});

describe("an untouched log", () => {
  it("is valid empty, with one entry and with many, and is counted", () => {
    expect(verifyChain([])).toEqual({ valid: true, entries: 0, brokenAtSeq: null });
    expect(verifyChain(chain(1))).toEqual({ valid: true, entries: 1, brokenAtSeq: null });
    expect(verifyChain(chain(30))).toEqual({ valid: true, entries: 30, brokenAtSeq: null });
  });

  it("links each entry to the one before", () => {
    const entries = chain(4);
    expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
    expect(entries.map((entry) => entry.prevHash)).toEqual([GENESIS_HASH, ...entries.slice(0, 3).map((entry) => entry.hash)]);
    expect(new Set(entries.map((entry) => entry.hash)).size).toBe(4);
  });

  it("gives the same result fed page by page", () => {
    const entries = chain(9);
    const verifier = new ChainVerifier();
    for (const page of [entries.slice(0, 4), entries.slice(4)]) for (const entry of page) verifier.push(entry);
    expect(verifier.result()).toEqual(verifyChain(entries));
  });

  it("ignores the recording time, which the hash does not cover", () => {
    expect(verifyChain(chain(3).map((entry) => ({ ...entry, recordedAt: new Date(0) }))).valid).toBe(true);
  });
});

describe("a changed log", () => {
  it.each<[string, (entry: AuditEntry) => AuditEntry]>([
    ["payload", (entry) => ({ ...entry, payload: { ...(entry.payload as object), n: 1000 } })],
    ["payload, deep inside", (entry) => ({ ...entry, payload: { inner: { list: [1, 2] } } })],
    ["event type", (entry) => ({ ...entry, eventType: "si.chance.markets.MarketResolved.v1" })],
    ["source", (entry) => ({ ...entry, source: "/chance/elsewhere" })],
    ["subject", (entry) => ({ ...entry, subject: "somebody" })],
    ["actor", (entry) => ({ ...entry, actor: "mallory" })],
    ["actor, removed", (entry) => ({ ...entry, actor: null })],
    ["time", (entry) => ({ ...entry, occurredAt: new Date(entry.occurredAt.getTime() + 1) })],
    ["correlation id", (entry) => ({ ...entry, correlationId: "other" })],
    ["causation id", (entry) => ({ ...entry, causationId: "other" })],
    ["event id", (entry) => ({ ...entry, eventId: "forged" })],
  ])("breaks at the entry whose %s changed", (_field, change) => {
    const original = chain(5);
    const changed = tampered(5, 2, change);
    expect(verifyChain(changed)).toEqual({ valid: false, entries: 5, brokenAtSeq: 3 });
    expect(findBreak(changed[2] as AuditEntry, original[1] as AuditEntry)).toBe("hash");
  });

  it("breaks at the first and at the last entry too", () => {
    expect(verifyChain(tampered(4, 0, (entry) => ({ ...entry, payload: { forged: true } }))).brokenAtSeq).toBe(1);
    expect(verifyChain(tampered(4, 3, (entry) => ({ ...entry, payload: { forged: true } }))).brokenAtSeq).toBe(4);
  });

  it("breaks after a removed entry, also when it was the first", () => {
    const entries = chain(5);
    expect(verifyChain([0, 1, 3, 4].map((index) => entries[index] as AuditEntry))).toEqual({ valid: false, entries: 4, brokenAtSeq: 4 });
    expect(findBreak(entries[3] as AuditEntry, entries[1] as AuditEntry)).toBe("seq");
    expect(verifyChain(entries.slice(1))).toEqual({ valid: false, entries: 4, brokenAtSeq: 2 });
  });

  it("breaks after a removed entry whose followers were renumbered but not rehashed", () => {
    const entries = chain(4);
    const renumbered = [entries[0] as AuditEntry, { ...(entries[2] as AuditEntry), seq: 2 }, { ...(entries[3] as AuditEntry), seq: 3 }];
    expect(verifyChain(renumbered)).toMatchObject({ valid: false, brokenAtSeq: 2 });
  });

  it("breaks where swapped entries start", () => {
    const entries = chain(5);
    expect(verifyChain([0, 2, 1, 3, 4].map((index) => entries[index] as AuditEntry))).toEqual({ valid: false, entries: 5, brokenAtSeq: 3 });
    expect(verifyChain([...entries].reverse())).toMatchObject({ valid: false, brokenAtSeq: 5 });
  });

  it("breaks at a previous hash that names another entry or nothing", () => {
    const entries = chain(4);
    for (const forged of [entries[0]?.hash ?? "", "ef".repeat(32), GENESIS_HASH, "no hash"]) {
      const changed = tampered(4, 2, (entry) => ({ ...entry, prevHash: forged }));
      expect(verifyChain(changed), forged).toEqual({ valid: false, entries: 4, brokenAtSeq: 3 });
      expect(findBreak(changed[2] as AuditEntry, entries[1] as AuditEntry)).toBe("prev_hash");
    }
  });

  it("breaks when the first entry does not start from the genesis hash", () => {
    const changed = tampered(3, 0, (entry) => ({ ...entry, prevHash: "ab".repeat(32) }));
    expect(verifyChain(changed).brokenAtSeq).toBe(1);
    expect(findBreak(changed[0] as AuditEntry, null)).toBe("prev_hash");
  });

  it("breaks at a stored hash that was replaced, also with text that is no hash", () => {
    const entries = chain(4);
    for (const forged of ["ab".repeat(32), "", "zz".repeat(32), entries[0]?.hash ?? ""]) {
      expect(verifyChain(tampered(4, 1, (entry) => ({ ...entry, hash: forged }))), forged).toEqual({ valid: false, entries: 4, brokenAtSeq: 2 });
    }
  });

  it("breaks at a changed seq", () => {
    const entries = chain(4);
    const changed = tampered(4, 2, (entry) => ({ ...entry, seq: 9 }));
    expect(verifyChain(changed).brokenAtSeq).toBe(9);
    expect(findBreak(changed[2] as AuditEntry, entries[1] as AuditEntry)).toBe("seq");
  });

  it("breaks after a resealed entry: its own hash fits, but the next entry still names the old one", () => {
    expect(verifyChain(tampered(4, 2, (entry) => reseal(entry, { payload: { forged: true } })))).toEqual({ valid: false, entries: 4, brokenAtSeq: 4 });
  });

  it("names the first break and keeps counting", () => {
    const changed = chain(6).map((entry, index) => (index === 1 || index === 4 ? { ...entry, payload: { forged: index } } : entry));
    expect(verifyChain(changed)).toEqual({ valid: false, entries: 6, brokenAtSeq: 2 });
  });
});

describe("what the chain cannot show", () => {
  it("misses entries cut off at the end", () => {
    expect(verifyChain(chain(5).slice(0, 3)).valid).toBe(true);
  });

  it("misses a rewrite that recomputes every later hash, which is why the newest hash is kept elsewhere", () => {
    const entries = chain(5);
    const rewritten: AuditEntry[] = [];
    let previous: ChainHead | null = null;
    for (const [index, entry] of entries.entries()) {
      const changed = reseal(entry, { prevHash: previous?.hash ?? GENESIS_HASH, ...(index === 1 ? { payload: { forged: true } } : {}) });
      rewritten.push(changed);
      previous = changed;
    }
    expect(verifyChain(rewritten).valid).toBe(true);
    expect(rewritten[4]?.hash).not.toBe(entries[4]?.hash);
  });
});
