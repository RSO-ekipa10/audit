// End-to-end check of a running audit on one machine. PostgreSQL 18, NATS with JetStream and the service run already
// (README, "Run it end to end"); this script is everybody else:
//   - the identity provider: it serves a key set and signs tokens, so audit verifies real signatures;
//   - the four publishers (tenants, payments, markets, trading), for two tenants;
//   - the owner of the database, who changes a row behind the service's back at the end.
// Every step is printed. The first one that does not come out as expected ends the run with exit code 1.
//
//   node scripts/e2e-local.mjs
// Settings, all optional: AUDIT_URL, NATS_URL, JWKS_PORT (the service's AUTH_JWKS_URL has to be
// http://127.0.0.1:<JWKS_PORT>/), AUTH_ISSUER and AUTH_AUDIENCE (what the service has), DATABASE_URL (the service's
// database, as its owner; without it the tampering is skipped, as it must be for an in-memory run).
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import pg from "pg";

const setting = (name, fallback) => process.env[name] || fallback;
const AUDIT_URL = setting("AUDIT_URL", "http://127.0.0.1:8080");
const NATS_URL = setting("NATS_URL", "nats://127.0.0.1:4222");
const JWKS_PORT = Number(setting("JWKS_PORT", "8099"));
const ISSUER = setting("AUTH_ISSUER", "http://localhost:8081/realms/chance");
const AUDIENCE = setting("AUTH_AUDIENCE", "chance");
const DATABASE_URL = setting("DATABASE_URL", "");

// A key id of its own per run: the service keeps the key set it fetched, and only an id it does not know makes it
// fetch again. A fixed id would have it check this run's tokens against the last run's key.
const KEY_ID = `e2e-${randomUUID()}`;
const GENESIS = "0".repeat(64);
// New tenants on every run, so a run never meets what an earlier one left in the database or on the broker.
const TENANT_A = randomUUID();
const TENANT_B = randomUUID();

class StepFailed extends Error {}
const say = (step, text) => console.log(`${new Date().toISOString()}  ${step.padEnd(11)} ${text}`);
function must(step, condition, text) {
  if (!condition) throw new StepFailed(`${step}: ${text}`);
}
/** Asks every 250 ms until `read` gives something; the consumers work in the background. */
async function until(step, read, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await read();
    if (found) return found;
    must(step, Date.now() < deadline, `still not so after ${timeoutMs / 1000} s`);
    await sleep(250);
  }
}

// --- the identity provider ---------------------------------------------------------------------------------
const signing = await generateKeyPair("RS256");
const stranger = await generateKeyPair("RS256");
const keySet = JSON.stringify({ keys: [{ ...(await exportJWK(signing.publicKey)), kid: KEY_ID, alg: "RS256", use: "sig" }] });
const identity = createServer((_request, response) => response.writeHead(200, { "content-type": "application/json" }).end(keySet));
await new Promise((resolve, reject) => identity.once("error", reject).listen(JWKS_PORT, "127.0.0.1", resolve));
say("identity", `serving the key set on http://127.0.0.1:${JWKS_PORT}/`);

/**
 * A token as the identity provider issues it: the tenant is the caller's one organization and the role a group of
 * it. `key` signs it; a key the key set does not hold makes a token the service must refuse.
 */
const token = ({ tenant, role = "tenant-admin", key = signing.privateKey }) =>
  new SignJWT({ realm_access: { roles: [] }, ...(tenant ? { organization: { [tenant]: { groups: [`/${role}`] } } } : {}) })
    .setProtectedHeader({ alg: "RS256", kid: KEY_ID })
    .setSubject("e2e-user")
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key);

/** A request to audit; `caller` is what the token says, or null for no token at all. */
async function call(path, caller = { tenant: TENANT_A }, method = "GET") {
  const headers = caller === null ? {} : { authorization: `Bearer ${await token(caller)}` };
  const response = await fetch(`${AUDIT_URL}${path}`, { method, headers });
  const text = await response.text();
  return { status: response.status, retryAfter: response.headers.get("retry-after"), body: text ? JSON.parse(text) : null };
}
const itemsOf = async (query, caller) => (await call(`/v1/audit?${query}`, caller)).body?.items ?? [];
const idsOf = (entries) => entries.map((entry) => entry.eventId).sort();

// --- the publishers ----------------------------------------------------------------------------------------
const SERVICES = ["tenants", "payments", "markets", "trading"];
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000);

/** A CloudEvent of a service, with its subject on the broker. The times are given, so `from` and `to` have known answers. */
function eventOf(service, name, tenant, data, { id = randomUUID(), correlation = "e2e", time = new Date(), type = `si.chance.${service}.${name}.v1` } = {}) {
  const envelope = { specversion: "1.0", id, type, source: `/chance/${service}`, time: time.toISOString(), datacontenttype: "application/json", tenantid: tenant, correlationid: correlation, causationid: randomUUID(), data };
  return { id, type, subject: `chance.${service}.${name}.${tenant}`, body: JSON.stringify(envelope) };
}

let broker;
let database;
try {
  await until("audit", async () => (await fetch(`${AUDIT_URL}/health/ready`).catch(() => null))?.ok);
  say("audit", `ready on ${AUDIT_URL}`);

  broker = await connect({ servers: NATS_URL });
  const manager = await jetstreamManager(broker);
  // Each stream belongs to its publisher; one that is there already is left as it is.
  for (const service of SERVICES) {
    const name = service.toUpperCase();
    if (!(await manager.streams.info(name).catch(() => null))) await manager.streams.add({ name, subjects: [`chance.${service}.>`] });
  }
  // On a fresh broker audit found no stream and tries again after a doubling wait of up to 30 s
  // (src/adapters/nats/nats-event-consumer.ts). Nothing is published before its durable consumers exist, so none of
  // the waits below has to cover that pause.
  const consumerOf = (service) => manager.consumers.info(service.toUpperCase(), `audit-${service}`);
  const consuming = async () => (await Promise.all(SERVICES.map((service) => consumerOf(service).then(() => true, () => false)))).every(Boolean);
  await until("consumers", consuming, 45_000);
  say("consumers", `audit reads the four streams: ${SERVICES.map((service) => `audit-${service}`).join(", ")}`);
  /** Publishes and gives the event's sequence number in its stream. */
  const publish = async (event) => (await jetstream(broker).publish(event.subject, new TextEncoder().encode(event.body))).seq;

  // 1. An event of a tenant without a log waits on the broker until the tenant's TenantCreated is recorded.
  const marketId = randomUUID();
  const depositId = randomUUID();
  const a = {
    created: eventOf("tenants", "TenantCreated", TENANT_A, { tenantId: TENANT_A, name: "E2E" }, { correlation: "corr-tenant", time: minutesAgo(60) }),
    deposit: eventOf("payments", "DepositSucceeded", TENANT_A, { depositId, userId: "trader-1", amount: 2500 }, { correlation: "corr-deposit", time: minutesAgo(50) }),
    market: eventOf("markets", "MarketOpened", TENANT_A, { marketId, adminId: "admin-1", question: "Will it rain?" }, { correlation: "corr-market", time: minutesAgo(40) }),
    trade: eventOf("trading", "TradeExecuted", TENANT_A, { marketId, userId: "trader-1", amount: 300 }, { correlation: "corr-market", time: minutesAgo(30) }),
    unknown: eventOf("markets", "WidgetRetired", TENANT_A, ["anything", { goes: true }], { time: minutesAgo(20), type: "si.chance.future.WidgetRetired.v9" }),
  };
  // Right after another run the service does not fetch the key set again for half a minute, and answers 401 until then.
  const trusted = async () => {
    const answer = await call("/v1/audit");
    return answer.status === 401 || answer.body?.code === "identity_provider_unavailable" ? null : answer;
  };
  const early = await until("identity", trusted, 40_000).catch(() => {
    throw new StepFailed(`identity: audit does not accept this script's tokens: its AUTH_JWKS_URL must be http://127.0.0.1:${JWKS_PORT}/, its issuer ${ISSUER} and its audience ${AUDIENCE}`);
  });
  must("held back", early.status === 503 && early.body.code === "tenant_not_ready" && early.retryAfter === "5", `expected 503 tenant_not_ready with Retry-After 5, got ${early.status} ${JSON.stringify(early.body)}`);
  // The deposit goes out only now: audit puts back each early delivery with a growing wait (up to 30 s), so one sent
  // before the identity wait could still be parked when the checks below look for it.
  const depositSeq = await publish(a.deposit);
  await until("held back", async () => (await consumerOf("payments")).delivered.stream_seq >= depositSeq);
  say("held back", `audit got a deposit of tenant A before its TenantCreated; the API answers 503 tenant_not_ready, Retry-After ${early.retryAfter}`);

  // 2. TenantCreated opens the log; then a market, a trade, the market once more, a type nobody knows and two messages
  // that are no events.
  await publish(a.created);
  await until("log opened", async () => (await call("/v1/audit")).status === 200);
  for (const event of [a.market, a.trade, a.market, a.unknown]) await publish(event);
  await publish({ subject: `chance.markets.Broken.${TENANT_A}`, body: JSON.stringify({ specversion: "1.0", id: randomUUID(), type: "t", source: "s" }) });
  await publish({ subject: `chance.markets.Broken.${TENANT_A}`, body: "{ not json" });

  // The second tenant gets one event of every publisher, two of them under a correlation id tenant A uses too.
  const otherMarket = randomUUID();
  const b = [
    eventOf("tenants", "TenantCreated", TENANT_B, { tenantId: TENANT_B, name: "Other" }),
    eventOf("payments", "DepositSucceeded", TENANT_B, { depositId: randomUUID(), userId: "trader-9", amount: 100 }),
    eventOf("markets", "MarketOpened", TENANT_B, { marketId: otherMarket, adminId: "admin-9", question: "Other?" }, { correlation: "corr-market" }),
    eventOf("trading", "TradeExecuted", TENANT_B, { marketId: otherMarket, userId: "trader-9", amount: 5 }, { correlation: "corr-market" }),
  ];
  for (const event of b) await publish(event);
  say("published", "tenant A: TenantCreated, a market, a trade, a repeat, an unknown type, two broken messages; tenant B: one event per publisher");

  // 3. What tenant A's log holds.
  await until("recorded", async () => (await itemsOf("limit=100")).length >= 5);
  await sleep(1500); // the repeat and the broken messages would have arrived by now
  const newestFirst = await itemsOf("limit=100");
  const log = [...newestFirst].reverse();
  must("recorded", log.length === 5, `expected 5 entries (a repeat and a broken message are none), got ${log.length}`);
  must("recorded", log.map((entry) => entry.seq).join() === "1,2,3,4,5", `seq is not 1 to 5: ${log.map((entry) => entry.seq)}`);
  must("recorded", log[0].eventId === a.created.id, "TenantCreated is not the first entry");
  must("recorded", log[0].prevHash === GENESIS && log.every((entry, at) => at === 0 || entry.prevHash === log[at - 1].hash), "the hashes do not chain");
  say("recorded", `newest first: ${newestFirst.map((entry) => `${entry.seq} ${entry.eventType.split(".").slice(-2).join(".")}`).join(", ")}`);

  const deposit = log.find((entry) => entry.eventId === a.deposit.id);
  must("held back", deposit?.seq > 1 && deposit.subject === depositId && deposit.actor === "trader-1", `the deposit that waited is wrong: ${JSON.stringify(deposit)}`);
  const unknown = log.find((entry) => entry.eventId === a.unknown.id);
  must("unknown type", unknown?.subject === TENANT_A && unknown.actor === null && Array.isArray(unknown.payload), `an unknown type was not recorded as it came: ${JSON.stringify(unknown)}`);
  say("recorded", `the deposit followed TenantCreated as seq ${deposit.seq}; the unknown type is seq ${unknown.seq} with its list as payload`);

  // 4. Filters and paging.
  const isoAgo = (minutes) => encodeURIComponent(minutesAgo(minutes).toISOString());
  const filters = [
    ["correlationId=corr-market", [a.market.id, a.trade.id]],
    [`type=${a.market.type},${a.trade.type}&subject=${marketId}`, [a.market.id, a.trade.id]],
    [`type=${a.created.type}&type=${a.deposit.type}`, [a.created.id, a.deposit.id]],
    [`from=${isoAgo(35)}`, [a.trade.id, a.unknown.id]],
    [`from=${isoAgo(35)}&to=${isoAgo(25)}`, [a.trade.id]],
    ["actor=trader-1", [a.deposit.id, a.trade.id]],
    ["actor=nobody", []],
  ];
  for (const [query, expected] of filters) {
    const found = idsOf(await itemsOf(query));
    must("filters", found.join() === [...expected].sort().join(), `?${decodeURIComponent(query)} should match ${expected.length} entries, matched ${found.length}`);
  }
  const first = (await call("/v1/audit?limit=2")).body;
  const second = (await call(`/v1/audit?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`)).body;
  const third = (await call(`/v1/audit?limit=2&cursor=${encodeURIComponent(second.nextCursor)}`)).body;
  const paged = [first, second, third].map((page) => page.items.map((entry) => entry.seq).join());
  must("paging", paged.join(" | ") === "5,4 | 3,2 | 1" && third.nextCursor === null, `pages of 2 came as ${paged.join(" | ")}`);
  must("filters", (await call("/v1/audit?limit=0")).status === 400, "limit=0 should be a 400");
  say("filters", "type (comma list and repeated), correlationId, subject, actor, from, to and the cursor all answer as they should");

  // 5. Who may read, and whose log.
  const answers = {
    "no token": (await call("/v1/audit", null)).status,
    "a token signed with another key": (await call("/v1/audit", { tenant: TENANT_A, key: stranger.privateKey })).status,
    "a trader, list": (await call("/v1/audit", { tenant: TENANT_A, role: "trader" })).status,
    "a trader, verify": (await call("/v1/audit/verify", { tenant: TENANT_A, role: "trader" })).status,
    "a token without an organization": (await call("/v1/audit", {})).status,
  };
  must("access", Object.values(answers).join() === "401,401,403,403,403", `expected 401, 401, 403, 403, 403, got ${JSON.stringify(answers)}`);
  say("access", Object.entries(answers).map(([who, status]) => `${who} ${status}`).join("; "));

  const theirs = await until("isolation", async () => {
    const items = await itemsOf("limit=100", { tenant: TENANT_B });
    return items.length >= 4 ? items : null;
  });
  must("isolation", idsOf(theirs).join() === idsOf(b.map((event) => ({ eventId: event.id }))).join(), `tenant B's admin sees ${JSON.stringify(idsOf(theirs))}`);
  must("isolation", SERVICES.every((service) => theirs.some((entry) => entry.source === `/chance/${service}`)), "tenant B misses a publisher");
  must("isolation", !newestFirst.some((entry) => b.some((event) => event.id === entry.eventId)), "tenant A's log holds an event of tenant B");
  say("isolation", "tenant B's admin sees its four entries, one per publisher, and tenant A's admin none of them, the shared correlation id included");

  const removal = await call("/v1/audit", { tenant: TENANT_A }, "DELETE");
  must("append-only", removal.status === 404, `DELETE /v1/audit answered ${removal.status}, expected 404`);
  say("append-only", "DELETE /v1/audit is a 404: no route writes");

  // 6. The chain, before and after the database owner changes a row.
  const intact = (await call("/v1/audit/verify")).body;
  must("verify", intact.valid === true && intact.entries === 5 && intact.brokenAtSeq === null, `verify of tenant A: ${JSON.stringify(intact)}`);
  say("verify", `tenant A: ${JSON.stringify(intact)}`);

  if (DATABASE_URL === "") {
    say("tampering", "skipped: DATABASE_URL is not set (an in-memory run has no database to change)");
  } else {
    const seq = log.find((entry) => entry.eventId === a.market.id).seq;
    const table = `"tenant_${TENANT_A.replaceAll("-", "")}".audit_entries`;
    database = new pg.Client({ connectionString: DATABASE_URL });
    await database.connect();

    const refusal = await database.query(`UPDATE ${table} SET payload = '{"amount": 1}'::jsonb WHERE seq = $1`, [seq]).then(
      () => null,
      (error) => error,
    );
    must("append-only", refusal?.code === "23001", `the trigger should refuse an UPDATE with 23001, got ${refusal?.code ?? "no error"}`);
    say("append-only", `an UPDATE of seq ${seq}, even by the table's owner, is refused: ${refusal.message}`);

    // Only the owner can switch the trigger off, here for the length of one transaction.
    await database.query("BEGIN");
    await database.query(`ALTER TABLE ${table} DISABLE TRIGGER audit_entries_append_only`);
    await database.query(`UPDATE ${table} SET payload = jsonb_set(payload, '{marketId}', '"tampered"') WHERE seq = $1`, [seq]);
    await database.query(`ALTER TABLE ${table} ENABLE TRIGGER audit_entries_append_only`);
    await database.query("COMMIT");
    say("tampering", `the owner switched the trigger off and changed the payload of seq ${seq}, the market`);

    const broken = (await call("/v1/audit/verify")).body;
    must("verify", broken.valid === false && broken.brokenAtSeq === seq && broken.entries === 5, `expected valid false, brokenAtSeq ${seq} and 5 entries, got ${JSON.stringify(broken)}`);
    say("verify", `tenant A after the change: ${JSON.stringify(broken)}`);
    const untouched = (await call("/v1/audit/verify", { tenant: TENANT_B })).body;
    must("verify", untouched.valid === true && untouched.entries === 4, `tenant B should still verify: ${JSON.stringify(untouched)}`);
    say("verify", `tenant B: ${JSON.stringify(untouched)}`);
  }
  say("done", "every step came out as expected");
} catch (error) {
  process.exitCode = 1;
  console.error(error instanceof StepFailed ? `FAILED  ${error.message}` : error);
} finally {
  await database?.end().catch(() => undefined);
  await broker?.drain().catch(() => undefined);
  identity.close();
  identity.closeAllConnections();
}
