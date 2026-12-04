import { describe, expect, it } from "vitest";
import { MAX_JSON_DEPTH, canonicalJson, isStorableJson, isStorableText } from "../../src/domain/json.js";

/** An array nested `levels` deep around the number 1. */
const nested = (levels: number): unknown => (levels === 0 ? 1 : [nested(levels - 1)]);

describe("the canonical text", () => {
  it("sorts keys at every level, has no whitespace and keeps arrays in order", () => {
    expect(canonicalJson({ z: 1, m: { y: [3, 1, 2], b: null }, "": false })).toBe('{"":false,"m":{"b":null,"y":[3,1,2]},"z":1}');
  });

  it("is the same for the same JSON in another key order", () => {
    const one: unknown = JSON.parse('{"p":1,"q":{"r":"s","t":[1,{"v":2,"u":3}]}}');
    const other: unknown = JSON.parse('{"q":{"t":[1,{"u":3,"v":2}],"r":"s"},"p":1}');
    expect(canonicalJson(one)).toBe(canonicalJson(other));
  });

  it("writes strings and numbers as JSON.stringify does, and leaves non-ASCII text unescaped", () => {
    expect(canonicalJson({ s: 'q"t\\b\nčž', n: [0, -0, 2.5, 1e21, 98765432101] })).toBe('{"n":[0,0,2.5,1e+21,98765432101],"s":"q\\"t\\\\b\\nčž"}');
  });

  it("changes with any value, key or type", () => {
    const text = canonicalJson({ k: 1 });
    for (const other of [{ k: 2 }, { j: 1 }, { k: "1" }, { k: [1] }, { k: true }]) expect(canonicalJson(other)).not.toBe(text);
  });

  it("orders keys by UTF-16 code unit: digits, upper case, underscore, lower case", () => {
    expect(canonicalJson({ b: 1, A: 2, _: 3, "9": 4 })).toBe('{"9":4,"A":2,"_":3,"b":1}');
  });

  it.each([[undefined], [() => 0], [Number.NaN], [Number.NEGATIVE_INFINITY], [5n], [Symbol("x")]])("refuses %s, at the top and inside", (value) => {
    expect(() => canonicalJson(value)).toThrow(TypeError);
    expect(() => canonicalJson({ inner: [value] })).toThrow(TypeError);
  });

  it("allows MAX_JSON_DEPTH levels and refuses one more", () => {
    expect(() => canonicalJson(nested(MAX_JSON_DEPTH))).not.toThrow();
    expect(() => canonicalJson(nested(MAX_JSON_DEPTH + 1))).toThrow("nested too deeply");
  });
});

describe("what PostgreSQL keeps unchanged", () => {
  it.each([[null], [false], [0], [-2.25], ["text"], [[]], [{}], [{ a: [1, { b: null }] }], ["čš😀"]])("takes %j", (value) => {
    expect(isStorableJson(value)).toBe(true);
  });

  it.each([
    [undefined, "undefined"],
    [Number.NaN, "NaN"],
    [Number.POSITIVE_INFINITY, "infinity"],
    [() => 1, "a function"],
    [new Date(0), "a date"],
    [new Map(), "a map"],
    [7n, "a bigint"],
    [Symbol("s"), "a symbol"],
    ["a\u0000b", "NUL in a string"],
    [{ "k\u0000": 1 }, "NUL in a key"],
    [{ a: undefined }, "an undefined member"],
    [[1, undefined], "an undefined item"],
    [nested(MAX_JSON_DEPTH + 1), "too deep"],
  ])("refuses %s (%s)", (value) => {
    expect(isStorableJson(value)).toBe(false);
  });

  it("takes exactly MAX_JSON_DEPTH levels and an object without a prototype", () => {
    expect(isStorableJson(nested(MAX_JSON_DEPTH))).toBe(true);
    expect(isStorableJson(Object.assign(Object.create(null) as object, { a: 1 }))).toBe(true);
  });

  it("knows a storable text", () => {
    expect(isStorableText("plain")).toBe(true);
    expect(isStorableText("nul\u0000")).toBe(false);
    expect(isStorableText("half \ud800")).toBe(false);
  });
});
