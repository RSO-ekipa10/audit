import { describe, expect, it } from "vitest";
import { boundedText, parseReceivedEvent } from "../../src/domain/envelope.js";
import { isStorableJson } from "../../src/domain/json.js";
import { cloudEvent, eventId } from "../support/harness.js";

// A lone surrogate survives JavaScript and the JSON escape "\ud800" but not PostgreSQL: text stores U+FFFD instead,
// which no longer matches the hashed value and breaks the tenant's chain for good, and jsonb refuses the escape, which
// would redeliver the message for ever. An envelope holding one is therefore invalid and gets terminated.

const LONE = ["\ud800", "a\udc00b", "\ud83dz", "z\ude00", "\udbff\udbff"];

/** The event as the consumer sees it: JSON text (with the surrogate as an escape), parsed again. */
const overTheWire = (overrides: Record<string, unknown>): unknown => JSON.parse(JSON.stringify(cloudEvent(overrides)));

describe("JSON that holds a lone surrogate", () => {
  it.each(LONE)("is refused for %j as a value, a key, and deep inside", (text) => {
    expect(isStorableJson(text)).toBe(false);
    expect(isStorableJson({ k: text })).toBe(false);
    expect(isStorableJson({ [text]: 1 })).toBe(false);
    expect(isStorableJson([[{ inner: [text] }]])).toBe(false);
    expect(boundedText(text)).toBeNull();
  });

  it("is told apart from surrogate pairs and other non-ASCII text, which are fine", () => {
    expect(isStorableJson("😀 Ž \u{10FFFF} 𝄞")).toBe(true);
    expect(isStorableJson({ "😀": "𝄞", Ž: ["č"] })).toBe(true);
    expect(boundedText("id-😀")).toBe("id-😀");
  });
});

describe("an envelope that holds a lone surrogate", () => {
  it.each(["id", "type", "source"])("is refused in its %s", (attribute) => {
    for (const text of LONE) expect(parseReceivedEvent(overTheWire({ [attribute]: `x${text}` })), `${attribute} ${JSON.stringify(text)}`).toBeNull();
  });

  it("is refused in its data, as a value or a key, at any depth", () => {
    for (const text of LONE) {
      expect(parseReceivedEvent(overTheWire({ data: { marketId: text } }))).toBeNull();
      expect(parseReceivedEvent(overTheWire({ data: { [text]: 1 } }))).toBeNull();
      expect(parseReceivedEvent(overTheWire({ data: [{ list: [text] }] }))).toBeNull();
    }
  });

  it("is kept with null ids when only the correlation or causation id holds one, since null stores fine", () => {
    expect(parseReceivedEvent(overTheWire({ correlationid: "c\ud800", causationid: "\udc00" }))).toMatchObject({ id: eventId(1), correlationId: null, causationId: null });
  });

  it("is accepted with surrogate pairs", () => {
    expect(parseReceivedEvent(overTheWire({ id: "ev-😀", data: { marketId: "m-😀" } }))).toMatchObject({ id: "ev-😀", data: { marketId: "m-😀" } });
  });
});
