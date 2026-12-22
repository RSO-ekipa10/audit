import { errors } from "jose";
import type { FlattenedJWSInput, JWK, JWSHeaderParameters } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signingKeys } from "../../src/web/signing-keys.js";
import type { SigningKeySettings } from "../../src/web/signing-keys.js";
import { createTestKeys } from "../support/tokens.js";

const MINUTE = 60_000;
const TOKEN: FlattenedJWSInput = { payload: "", signature: "" };

describe("the identity provider's signing keys", () => {
  let published: { keys: JWK[] };
  let answer: () => Promise<Response>;
  let fetches: number;
  let stale: unknown[];

  beforeAll(async () => {
    published = await (await createTestKeys()).jwks();
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fetches = 0;
    stale = [];
    works();
  });
  afterEach(() => vi.useRealTimers());

  const works = () => (answer = () => Promise.resolve(Response.json(published)));
  const fails = () => (answer = () => Promise.reject(new TypeError("fetch failed")));
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  function keys(settings: SigningKeySettings = {}) {
    const get = signingKeys(new URL("http://identity.test/certs"), {
      ...settings,
      onStale: (error) => stale.push(error),
      fetch: () => {
        fetches += 1;
        return answer();
      },
    });
    const { alg, kid } = published.keys[0] as { alg: string; kid: string };
    return (changes: Partial<JWSHeaderParameters> = {}) => Promise.resolve(get({ alg, kid, ...changes }, TOKEN)).then(() => "found");
  }

  it("fetches once and keeps the set for 10 minutes", async () => {
    const find = keys();
    await expect(find()).resolves.toBe("found");
    later(9 * MINUTE);
    await find();
    expect(fetches).toBe(1);
    later(2 * MINUTE);
    await find();
    expect(fetches).toBe(2);
    expect(stale).toEqual([]);
  });

  it("uses the last set when the next fetch fails, and tries again only after a pause", async () => {
    const find = keys();
    await find();
    fails();
    later(11 * MINUTE);

    await expect(find()).resolves.toBe("found");
    await find();
    expect(fetches).toBe(2);
    expect(stale).toEqual([new TypeError("fetch failed")]);

    later(10_000);
    await find();
    expect(fetches).toBe(3);

    works();
    later(10_000);
    await find();
    later(MINUTE);
    await find();
    expect(fetches).toBe(4);
  });

  it("gives the last set up an hour after it was fetched", async () => {
    const find = keys();
    await find();
    fails();
    later(60 * MINUTE);
    await expect(find()).resolves.toBe("found");
    later(1);
    await expect(find()).rejects.toThrow("fetch failed");
    works();
    await expect(find()).resolves.toBe("found");
  });

  it("fails while it never had a set, and asks again at the next token", async () => {
    fails();
    const find = keys();
    await expect(find()).rejects.toThrow("fetch failed");
    works();
    await expect(find()).resolves.toBe("found");
    expect(stale).toEqual([]);
  });

  it("blames the outage for a key id the last set lacks, and the token once the set can be fetched", async () => {
    const find = keys();
    await find();
    fails();
    later(MINUTE);
    await expect(find({ kid: "new-key" })).rejects.toThrow("fetch failed");
    await expect(find({ kid: "new-key" })).rejects.toThrow("fetch failed");
    expect(fetches).toBe(2);

    works();
    later(10_000);
    await expect(find({ kid: "new-key" })).rejects.toBeInstanceOf(errors.JWKSNoMatchingKey);
  });

  it("falls back for a status other than 200 and for a body that is no key set too", async () => {
    const find = keys({ pauseMs: 0 });
    await find();
    later(11 * MINUTE);
    for (const broken of [() => new Response("no", { status: 503 }), () => new Response("<html>"), () => Response.json({ keys: "none" })]) {
      answer = () => Promise.resolve(broken());
      await expect(find()).resolves.toBe("found");
    }
    expect(stale).toHaveLength(3);
  });
});
