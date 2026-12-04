// JSON as events carry it, and the single canonical text of a JSON value that the hash chain is computed over.

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** Deeper payloads are refused, so none of the recursion below can exhaust the stack. */
export const MAX_JSON_DEPTH = 64;

// With the u flag, \p{Surrogate} matches only a surrogate that is not half of a valid pair.
const LONE_SURROGATE = /\p{Surrogate}/u;

/**
 * A text PostgreSQL gives back unchanged. NUL is refused by text and jsonb. A lone surrogate is legal in a JavaScript
 * string and as the JSON escape "\ud800", but the driver sends UTF-8 and turns it into U+FFFD, so the stored text would no
 * longer be the hashed one (and jsonb refuses the escape outright).
 */
export function isStorableText(value: string): boolean {
  return !value.includes("\u0000") && !LONE_SURROGATE.test(value);
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * A value a jsonb column stores and returns unchanged: null, booleans, finite numbers, storable strings, arrays and plain
 * objects with storable keys, nested at most MAX_JSON_DEPTH levels. Dates, maps, undefined, NaN and the like are not.
 */
export function isStorableJson(value: unknown, depth = 0): value is JsonValue {
  if (depth > MAX_JSON_DEPTH) return false;
  switch (typeof value) {
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "string":
      return isStorableText(value);
    case "object":
      if (value === null) return true;
      if (Array.isArray(value)) return value.every((item) => isStorableJson(item, depth + 1));
      return isPlainObject(value) && Object.entries(value).every(([key, item]) => isStorableText(key) && isStorableJson(item, depth + 1));
    default:
      return false;
  }
}

// Plain < and > compare UTF-16 code units; localeCompare would depend on the machine's locale.
const byKey = ([a]: [string, unknown], [b]: [string, unknown]): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The canonical text of a JSON value: object keys sorted by UTF-16 code unit (alphabetical for ASCII), no whitespace,
 * strings and numbers written as JSON.stringify writes them. Equal JSON gives an equal text whatever the key order, and
 * any change gives another one. Throws a TypeError for what is not JSON (undefined, a function, NaN, a bigint ...).
 */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_JSON_DEPTH) throw new TypeError("The value is nested too deeply");
  switch (typeof value) {
    case "boolean":
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("A JSON number must be finite");
      return JSON.stringify(value);
    case "object": {
      if (value === null) return "null";
      if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, depth + 1)).join(",")}]`;
      const members = Object.entries(value).sort(byKey);
      return `{${members.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item, depth + 1)}`).join(",")}}`;
    }
    default:
      throw new TypeError(`A ${typeof value} is not a JSON value`);
  }
}
