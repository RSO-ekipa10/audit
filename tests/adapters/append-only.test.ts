import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The database refuses UPDATE, DELETE and TRUNCATE on audit_entries (tests/integration). This makes sure the service
// never tries: no file in src changes, removes or drops an entry, its table or its trigger.

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
const SOURCES = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts"))
  .map((file) => file.replaceAll("\\", "/"));
const text = (file: string): string => readFileSync(join(SRC, file), "utf8");

const FORBIDDEN: [string, RegExp][] = [
  ["an UPDATE of audit_entries", /\bUPDATE\s+(?:"?\w+"?\.)?audit_entries\b/i],
  ["a DELETE from audit_entries", /\bDELETE\s+FROM\s+(?:"?\w+"?\.)?audit_entries\b/i],
  ["a TRUNCATE", /\bTRUNCATE\b/i],
  ["a DROP of a table, trigger or schema", /\bDROP\s+(?:TABLE|TRIGGER|SCHEMA)\b/i],
  ["an ALTER of audit_entries", /\bALTER\s+TABLE\s+(?:"?\w+"?\.)?audit_entries\b/i],
  ["a trigger switched off", /\bDISABLE\s+TRIGGER\b/i],
];

describe("an append-only log", () => {
  it("is checked over the files that write it", () => {
    expect(SOURCES).toEqual(expect.arrayContaining(["adapters/postgres/postgres-repositories.ts", "adapters/memory/memory-store.ts", "usecases/record-event.ts"]));
  });

  it.each(FORBIDDEN)("has no source with %s", (_what, pattern) => {
    expect(SOURCES.filter((file) => pattern.test(text(file)))).toEqual([]);
  });

  it("has no port method that changes or removes an entry", () => {
    const methods = [...text("usecases/ports.ts").matchAll(/^ {2}(\w+)[<(]/gm)].map((match) => match[1] ?? "");
    expect(methods.length).toBeGreaterThan(0);
    // purgeInbox forgets the ids of handled events, in a table of its own.
    expect(methods.filter((name) => /^(update|delete|remove|purge|truncate|clear|set|save|replace|edit|modify)/i.test(name))).toEqual(["purgeInbox"]);
  });

  it("deletes from the inbox and from nothing else", () => {
    const deleted = SOURCES.flatMap((file) => [...text(file).matchAll(/\bDELETE\s+FROM\s+(\S+)/gi)].map((match) => match[1]));
    expect(deleted).toEqual(["shared.inbox"]);
  });
});
