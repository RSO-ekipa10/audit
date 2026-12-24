import { ROOT_CONTEXT, SpanKind, context } from "@opentelemetry/api";
import type { Attributes } from "@opentelemetry/api";
import type pg from "pg";
import { inSpan, inTrace } from "./span.js";

const SYSTEM: Attributes = { "db.system.name": "postgresql" };

/**
 * What a statement does and to which table, or which function it calls: "INSERT shared.outbox", "SELECT set_config",
 * "COMMIT". Comments, literals and whatever stands in parentheses go first, so that neither a word of a migration's text
 * nor a value nor the table of a subquery ends up as the name.
 */
export function describeStatement(sql: string): { name: string; operation: string; table: string | null } {
  let outer = sql.replace(/--.*$/gm, "").replace(/'[^']*'/g, "");
  const called = /^\s*select\s+([a-z_]\w*)\s*\(/i.exec(outer)?.[1];
  for (let before = ""; before !== outer; ) {
    before = outer;
    outer = outer.replace(/\([^()]*\)/g, "");
  }
  const operation = /^\s*([a-z]+)/i.exec(outer)?.[1]?.toUpperCase() ?? "SQL";
  const table = /\b(?:from|into|update)\s+([a-z_][\w.]*)/i.exec(outer)?.[1] ?? null;
  const target = table ?? called;
  return { name: target === undefined ? operation : `${operation} ${target}`, operation, table };
}

type Query = (...args: unknown[]) => unknown;

/** The text of a call that answers with a promise; null for one with a callback and for a cursor. */
function awaitedText([statement, ...rest]: unknown[]): string | null {
  if (typeof rest.at(-1) === "function") return null;
  if (typeof statement === "string") return statement;
  if (typeof statement !== "object" || statement === null || "submit" in statement) return null;
  return "text" in statement && typeof statement.text === "string" ? statement.text : null;
}

function traceQueries(target: { query: unknown }): void {
  const query = (target.query as Query).bind(target);
  target.query = (...args: unknown[]) => {
    const text = inTrace() ? awaitedText(args) : null;
    if (text === null) return query(...args);
    const { name, operation, table } = describeStatement(text);
    const attributes = { ...SYSTEM, "db.operation.name": operation, ...(table === null ? {} : { "db.collection.name": table }) };
    return inSpan(name, { kind: SpanKind.CLIENT, attributes }, () => query(...args) as Promise<unknown>);
  };
}

/**
 * Gives each statement of a request a span, and each wait for a connection one, "pool.connect". Neither the text of a
 * statement nor its values are in it. To be called before the pool is used: a connection it has already stays silent.
 *
 * pool.query takes a client by itself and asks it with a callback. That runs whenever a client gets free, in the context
 * of whoever freed it, so the span is made around pool.query and calls with a callback are left alone.
 */
export function traceDatabase(pool: pg.Pool): void {
  traceQueries(pool);
  pool.on("connect", (client) => traceQueries(client));
  const open = pool.connect.bind(pool) as (...args: unknown[]) => Promise<pg.PoolClient>;
  // A connection keeps the context it was opened in, and outlives the request that needed it first by hours: what it
  // reports later must not carry that request's trace.
  const connect = (...args: unknown[]) => context.with(ROOT_CONTEXT, () => open(...args));
  const traced = (...args: unknown[]) =>
    args.length > 0 || !inTrace() ? connect(...args) : inSpan("pool.connect", { kind: SpanKind.CLIENT, attributes: SYSTEM }, () => connect());
  pool.connect = traced as typeof pool.connect;
}
