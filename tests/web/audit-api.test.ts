import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_CONCURRENT_VERIFIES, VERIFY_BUSY_RETRY_SECONDS } from "../../src/usecases/application.js";
import { responseErrors } from "../support/contracts.js";
import { MARKET_ID, TENANT_A, TENANT_B, cloudEvent, createHarness, eventId, tenantCreated } from "../support/harness.js";

// The two audit routes through the whole web application: real tokens, the in-memory store, and every answer held
// against contracts/openapi.yaml.

const LIST = "/v1/audit";
const VERIFY = "/v1/audit/verify";
const ROUTES = [LIST, VERIFY];
const PROBLEM = "application/problem+json";
/** A well-formed tenant id nobody sent a TenantCreated for. */
const UNKNOWN_TENANT = "018f3c1e-7a00-7000-8000-0000000000cc";

const OPENED = "si.chance.markets.MarketOpened.v1";
const DEPOSITED = "si.chance.payments.DepositSucceeded.v1";
const NEVER_SEEN = "si.chance.future.WidgetRetired.v9";
const hour = (h: number): string => `2026-11-01T${String(h).padStart(2, "0")}:00:00.000Z`;

type Harness = Awaited<ReturnType<typeof createHarness>>;
let h: Harness;

// Tenant A: TenantCreated (seq 1), a market at 11:00 (2), a deposit at 12:00 (3), an unknown type at 13:00 (4).
// Tenant B: TenantCreated and one market that shares nothing with A but its type.
beforeAll(async () => {
  h = await createHarness();
  await h.record(tenantCreated(TENANT_A, 1));
  await h.record(tenantCreated(TENANT_B, 2));
  await h.record(cloudEvent({ id: eventId(10), type: OPENED, time: hour(11), correlationid: "c-1", data: { marketId: MARKET_ID, adminId: "admin-1", question: "Q?" } }));
  await h.record(cloudEvent({ id: eventId(11), type: DEPOSITED, time: hour(12), correlationid: "c-2", data: { depositId: "dep-1", userId: "user-1", amount: 500 } }));
  await h.record(cloudEvent({ id: eventId(12), type: NEVER_SEEN, time: hour(13), data: [1, "two", { three: null }] }));
  await h.record(cloudEvent({ id: eventId(20), tenantid: TENANT_B, type: OPENED, time: hour(11), correlationid: "c-b", data: { marketId: "market-of-b" } }));
});
afterAll(async () => {
  await h.app.close();
});

const adminOf = (tenant: string) => h.bearer({ roles: ["tenant-admin"], organization: [tenant] });

async function get(url: string, headers: Record<string, string> = {}) {
  const response = await h.app.inject({ method: "GET", url, headers });
  return { status: response.statusCode, headers: response.headers, body: response.json<any>() };
}

/** GET as tenant A's admin. */
const asAdmin = async (url: string) => get(url, await adminOf(TENANT_A));
const seqsOf = (body: { items: Array<{ seq: number }> }): number[] => body.items.map((entry) => entry.seq);
const eventIdsOf = (body: { items: Array<{ eventId: string }> }): string[] => body.items.map((entry) => entry.eventId);

describe.each(ROUTES)("who may call GET %s", (url) => {
  it("answers 401 with a Bearer challenge when there is no token", async () => {
    const response = await get(url);
    expect(response.status).toBe(401);
    expect(response.headers["www-authenticate"]).toBe("Bearer");
    expect(response.headers["content-type"]).toContain(PROBLEM);
    expect(response.body).toMatchObject({ code: "unauthorized", status: 401, instance: url });
    expect(responseErrors(url, "get", 401, response.body)).toEqual([]);
  });

  it("answers 401 for a token that does not hold: expired, signed with another key, for another audience, or no bearer token at all", async () => {
    const claims = { roles: ["tenant-admin"], organization: [TENANT_A] };
    const wrong = [
      `Bearer ${await h.keys.sign({ ...claims, expiresIn: -60 })}`,
      `Bearer ${await h.keys.signWithOtherKey(claims)}`,
      `Bearer ${await h.keys.sign({ ...claims, audience: "someone-else" })}`,
      "Basic dXNlcjpwYXNz",
    ];
    for (const authorization of wrong) expect((await get(url, { authorization })).status, authorization.slice(0, 12)).toBe(401);
  });

  it("answers 401 for a token of two organizations: the tenant must be one", async () => {
    expect((await get(url, await h.bearer({ roles: ["tenant-admin"], organization: [TENANT_A, TENANT_B] }))).status).toBe(401);
  });

  it.each([[[]], [["trader"]], [["platform-admin"]], [["trader", "platform-admin"]]])("answers 403 for the roles %j", async (roles) => {
    const response = await get(url, await h.bearer({ roles, organization: [TENANT_A] }));
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: "forbidden", detail: "The tenant-admin role is required" });
    expect(responseErrors(url, "get", 403, response.body)).toEqual([]);
  });

  it("answers 403 without an organization: the tenant role is the organization's group, so the role is missing too", async () => {
    const response = await get(url, await h.bearer({ roles: ["tenant-admin"] }));
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ detail: "The tenant-admin role is required" });
  });

  it.each(["acme", "not-a-uuid", "../shared", `${TENANT_A}x`, "' OR 1=1 --", " "])("answers 403, not a server error, for a tenant admin of the organization %j, which is no tenant id", async (alias) => {
    const response = await get(url, await h.bearer({ roles: ["tenant-admin"], organization: [alias] }));
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: "forbidden", detail: "The token names no tenant" });
    expect(responseErrors(url, "get", 403, response.body)).toEqual([]);
  });

  it("answers 503 tenant_not_ready with Retry-After for a tenant whose TenantCreated is still to come", async () => {
    const response = await get(url, await adminOf(UNKNOWN_TENANT));
    expect(response.status).toBe(503);
    expect(response.headers["retry-after"]).toBe("5");
    expect(response.headers["content-type"]).toContain(PROBLEM);
    expect(response.body).toMatchObject({ code: "tenant_not_ready", status: 503 });
    expect(responseErrors(url, "get", 503, response.body)).toEqual([]);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"] as const)("has no %s: nothing writes to the log", async (method) => {
    const response = await h.app.inject({ method, url, headers: await adminOf(TENANT_A), ...(method === "DELETE" ? {} : { payload: {} }) });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: "not_found" });
  });
});

describe("the tenant of the token", () => {
  it("is read from an organization claim keyed by alias, and in any letter case", async () => {
    const keyed = await get(VERIFY, await h.bearer({ roles: ["tenant-admin"], organization: { [TENANT_A]: { id: "x" } } }));
    expect(keyed.body).toMatchObject({ valid: true, entries: 4 });
    const upper = await get(VERIFY, await adminOf(TENANT_A.toUpperCase()));
    expect(upper.body).toMatchObject({ valid: true, entries: 4 });
  });

  it("is the only tenant a caller sees", async () => {
    const own = await get(LIST, await adminOf(TENANT_B));
    expect(eventIdsOf(own.body)).toEqual([eventId(20), eventId(2)]);
    expect(seqsOf((await asAdmin(`${LIST}?type=${OPENED}`)).body)).toEqual([2]);
  });

  it("cannot be replaced by anything in the request: a query parameter, a header and a path segment change nothing", async () => {
    const asked = await get(`${LIST}?tenantId=${TENANT_A}&tenant=${TENANT_A}`, { ...(await adminOf(TENANT_B)), "x-tenant-id": TENANT_A });
    expect(asked.status).toBe(200);
    expect(eventIdsOf(asked.body)).toEqual([eventId(20), eventId(2)]);
    expect(JSON.stringify(asked.body)).not.toContain(MARKET_ID);
    expect((await get(`${LIST}/${TENANT_A}`, await adminOf(TENANT_B))).status).toBe(404);
  });

  it("is checked before the query: a trader with a bad limit gets 403, not 400", async () => {
    expect((await get(`${LIST}?limit=0`, await h.bearer({ roles: ["trader"], organization: [TENANT_A] }))).status).toBe(403);
  });
});

describe("GET /v1/audit", () => {
  it("lists the tenant's entries newest first, as the contract describes them", async () => {
    const response = await asAdmin(LIST);
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(seqsOf(response.body)).toEqual([4, 3, 2, 1]);
    expect(response.body.nextCursor).toBeNull();
    expect(responseErrors(LIST, "get", 200, response.body)).toEqual([]);
  });

  it("sends every field of an entry, the hashes chained from 64 zeros", async () => {
    const [, deposit, market, created] = (await asAdmin(LIST)).body.items;
    expect(market).toEqual({
      seq: 2,
      eventId: eventId(10),
      eventType: OPENED,
      source: "/chance/markets",
      subject: MARKET_ID,
      actor: "admin-1",
      occurredAt: hour(11),
      recordedAt: h.clock.now().toISOString(),
      correlationId: "c-1",
      causationId: "req-1",
      payload: { marketId: MARKET_ID, adminId: "admin-1", question: "Q?" },
      prevHash: created.hash,
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(created.prevHash).toBe("0".repeat(64));
    expect(deposit).toMatchObject({ subject: "dep-1", actor: "user-1", prevHash: market.hash, payload: { depositId: "dep-1", userId: "user-1", amount: 500 } });
  });

  it("lists an event type it has never seen like any other, with data that is a list", async () => {
    const [unknown] = (await asAdmin(LIST)).body.items;
    expect(unknown).toMatchObject({ seq: 4, eventType: NEVER_SEEN, subject: TENANT_A, actor: null, payload: [1, "two", { three: null }] });
  });

  it.each([
    ["one type", `type=${OPENED}`, [2]],
    ["a repeated type", `type=${OPENED}&type=${DEPOSITED}`, [3, 2]],
    ["a comma list of types", `type=${OPENED},${DEPOSITED}`, [3, 2]],
    ["a type nothing has", "type=si.chance.nothing.Never.v1", []],
    ["from and to, both ends included", `from=${encodeURIComponent("2026-11-01T12:00:00+00:00")}&to=2026-11-01T13:00:00Z`, [4, 3]],
    ["a time with another offset", `from=${encodeURIComponent("2026-11-01T13:00:00+01:00")}&to=${encodeURIComponent("2026-11-01T13:00:00+01:00")}`, [3]],
    ["the correlation id", "correlationId=c-2", [3]],
    ["the actor", "actor=admin-1", [2]],
    ["the subject", `subject=${MARKET_ID}`, [2]],
    ["filters that exclude each other", `subject=${MARKET_ID}&actor=user-1`, []],
  ])("filters by %s", async (_what, query, expected) => {
    const response = await asAdmin(`${LIST}?${query}`);
    expect(response.status).toBe(200);
    expect(seqsOf(response.body)).toEqual(expected);
  });

  it("pages with limit and the cursor of the page before", async () => {
    const first = await asAdmin(`${LIST}?limit=3`);
    expect(seqsOf(first.body)).toEqual([4, 3, 2]);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    expect(responseErrors(LIST, "get", 200, first.body)).toEqual([]);

    const second = await asAdmin(`${LIST}?limit=3&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    expect(seqsOf(second.body)).toEqual([1]);
    expect(second.body.nextCursor).toBeNull();
  });

  it.each([
    ["limit=0", "limit"],
    ["limit=501", "limit"],
    ["limit=abc", "limit"],
    ["limit=1.5", "limit"],
    ["from=yesterday", "from"],
    ["from=2026-11-01", "from"],
    ["to=2026-11-01T10:00:00", "to"],
    ["from=2026-11-02T00:00:00Z&to=2026-11-01T00:00:00Z", "from"],
    ["cursor=not-a-cursor", "cursor"],
    ["cursor=", "cursor"],
    [`cursor=${"x".repeat(513)}`, "cursor"],
    ["actor=", "actor"],
    [`correlationId=${"x".repeat(256)}`, "correlationId"],
    ["subject=", "subject"],
    ["type=", "type"],
    // PostgreSQL refuses a NUL, which would be a 500.
    ["actor=%00", "actor"],
    ["subject=a%00b", "subject"],
    ["type=t-1,%00", "type"],
    [Array.from({ length: 21 }, (_, n) => `type=t-${n}`).join("&"), "type"],
    [`type=${Array.from({ length: 21 }, (_, n) => `t-${n}`).join(",")}`, "type"],
  ])("answers 400 for ?%s and names the field", async (query, field) => {
    const response = await asAdmin(`${LIST}?${query}`);
    expect(response.status).toBe(400);
    expect(response.headers["content-type"]).toContain(PROBLEM);
    expect(response.body).toMatchObject({ type: "urn:chance:problem:validation-failed", code: "validation_failed", status: 400, instance: LIST });
    // An item of a list is named with its place: type.3.
    expect(response.body.errors.map((error: { field: string }) => error.field.split(".")[0])).toContain(field);
    expect(responseErrors(LIST, "get", 400, response.body)).toEqual([]);
  });

  it("names every bad parameter of a request at once", async () => {
    const response = await asAdmin(`${LIST}?limit=0&actor=&from=yesterday`);
    expect(response.body.errors.map((error: { field: string }) => error.field).sort()).toEqual(["actor", "from", "limit"]);
  });

  it("sends back the caller's correlation id, or one of its own", async () => {
    const sent = await get(LIST, { ...(await adminOf(TENANT_A)), "x-correlation-id": "corr-from-client" });
    expect(sent.headers["x-correlation-id"]).toBe("corr-from-client");
    expect((await asAdmin(LIST)).headers["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("is unchanged by everything above: reading never writes", async () => {
    expect(seqsOf((await asAdmin(LIST)).body)).toEqual([4, 3, 2, 1]);
  });
});

describe("GET /v1/audit/verify", () => {
  it("recomputes the chain of the caller's tenant, and of no other", async () => {
    const response = await asAdmin(VERIFY);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ valid: true, entries: 4, brokenAtSeq: null, next: null });
    expect(responseErrors(VERIFY, "get", 200, response.body)).toEqual([]);
    expect((await get(VERIFY, await adminOf(TENANT_B))).body).toEqual({ valid: true, entries: 2, brokenAtSeq: null, next: null });
  });

  it("goes through a longer log piece by piece, each from where the one before ended", async () => {
    const small = await createHarness({ verifyMaxEntries: 2 });
    for (const event of [tenantCreated(TENANT_A, 1), ...[2, 3, 4, 5].map((n) => cloudEvent({ id: eventId(n) }))]) await small.record(event);
    const headers = await small.bearer({ roles: ["tenant-admin"], organization: [TENANT_A] });
    const ask = async (query = "") => {
      const response = await small.app.inject({ method: "GET", url: `${VERIFY}${query}`, headers });
      expect(responseErrors(VERIFY, "get", response.statusCode, response.json())).toEqual([]);
      return response.json<{ valid: boolean; entries: number; next: { after: number; hash: string } | null }>();
    };

    const pieces = [await ask()];
    for (let next = pieces[0]?.next; next; next = pieces.at(-1)?.next) pieces.push(await ask(`?after=${next.after}&hash=${next.hash}`));
    await small.app.close();

    expect(pieces.map(({ valid, entries, next }) => [valid, entries, next?.after])).toEqual([[true, 2, 2], [true, 2, 4], [true, 1, undefined]]);
  });

  it("takes a place in the log only whole and well formed, and ignores every other parameter", async () => {
    const hash = "a".repeat(64);
    for (const [query, field] of [["after=2", "hash"], [`hash=${hash}`, "after"], [`after=0&hash=${hash}`, "after"], [`after=x&hash=${hash}`, "after"], ["after=2&hash=abc", "hash"]] as const) {
      const refused = await asAdmin(`${VERIFY}?${query}`);
      expect(refused, query).toMatchObject({ status: 400, body: { code: "validation_failed", errors: [{ field }] } });
      expect(responseErrors(VERIFY, "get", 400, refused.body)).toEqual([]);
    }
    expect((await asAdmin(`${VERIFY}?limit=0&type=x`)).body).toEqual({ valid: true, entries: 4, brokenAtSeq: null, next: null });
    // An entry that is not in the log with this hash is an answer, no mistake of the caller.
    expect((await asAdmin(`${VERIFY}?after=2&hash=${hash}`)).body).toEqual({ valid: false, entries: 0, brokenAtSeq: 2, next: null });
  });

  it("stops when the caller hangs up, and not before", async () => {
    const own = await createHarness();
    await own.record(tenantCreated(TENANT_A, 1));
    const headers = await own.bearer({ roles: ["tenant-admin"], organization: [TENANT_A] });
    const address = await own.app.listen({ port: 0, host: "127.0.0.1" });
    const signals: (AbortSignal | undefined)[] = [];
    const verify = own.useCases.verifyChain.bind(own.useCases);
    const caller = new AbortController();
    let mayAnswer: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (mayAnswer = resolve));
    own.useCases.verifyChain = async (tenantId, options) => {
      signals.push(options?.signal);
      await held;
      return verify(tenantId, options);
    };

    const request = fetch(`${address}${VERIFY}`, { headers, signal: caller.signal }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]?.aborted).toBe(false);
    caller.abort();
    await request;
    await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
    mayAnswer();

    await own.app.close();
  });

  it("answers 503 verify_busy with Retry-After to a second check of a tenant and to one over the service's limit, and 200 again after them", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = h.store.tenantTransaction.bind(h.store);
    const held = vi.spyOn(h.store, "tenantTransaction").mockImplementation((tenantId, work, options) => gate.then(() => read(tenantId, work, options)));
    const [adminA, adminB, adminOfUnknown] = await Promise.all([adminOf(TENANT_A), adminOf(TENANT_B), adminOf(UNKNOWN_TENANT)]);
    const expectBusy = (refused: Awaited<ReturnType<typeof get>>) => {
      expect(refused.status).toBe(503);
      expect(refused.headers["retry-after"]).toBe(String(VERIFY_BUSY_RETRY_SECONDS));
      expect(refused.body).toMatchObject({ type: "urn:chance:problem:verify-busy", code: "verify_busy", status: 503, instance: VERIFY });
      expect(responseErrors(VERIFY, "get", 503, refused.body)).toEqual([]);
    };
    try {
      const ofA = get(VERIFY, adminA);
      await vi.waitFor(() => expect(held).toHaveBeenCalledTimes(1));
      expectBusy(await get(VERIFY, adminA));

      // A's check takes no place from B's.
      const ofB = get(VERIFY, adminB);
      await vi.waitFor(() => expect(held).toHaveBeenCalledTimes(MAX_CONCURRENT_VERIFIES));
      expectBusy(await get(VERIFY, adminOfUnknown));

      release();
      expect((await Promise.all([ofA, ofB])).map((response) => response.status)).toEqual([200, 200]);
    } finally {
      release();
      held.mockRestore();
    }
    expect((await asAdmin(VERIFY)).status).toBe(200);
  });
});
