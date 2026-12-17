import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import type { ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

type Document = Record<string, any>;

const load = (file: string): Document => parse(readFileSync(new URL(`../../contracts/${file}`, import.meta.url), "utf8")) as Document;

/** The contracts as the tests see them: the parsed YAML, nothing resolved. */
export const openapi = load("openapi.yaml");
export const asyncapi = load("asyncapi.yaml");

// OpenAPI 3.1 writes its schemas in JSON Schema 2020-12; AsyncAPI 3.0 defaults to draft-07. strict is off because both
// documents carry keywords a plain validator does not know.
const openapiAjv = new Ajv2020({ strict: false, allErrors: true });
const asyncapiAjv = new Ajv({ strict: false, allErrors: true });
for (const ajv of [openapiAjv, asyncapiAjv]) addFormats.default(ajv);

/** What a `$ref: '#/a/b'` inside a document points at; a node without one is returned as it is. */
export function resolve(document: Document, node: any): any {
  if (typeof node?.$ref !== "string") return node;
  return node.$ref
    .replace(/^#\//, "")
    .split("/")
    .reduce((at: any, key: string) => at?.[key], document);
}

// A schema is compiled next to its document's components, so the references inside it find their targets.
const compiled = new Map<object, ValidateFunction>();
function validatorOf(ajv: Ajv, document: Document, schema: object): ValidateFunction {
  let validate = compiled.get(schema);
  if (validate === undefined) {
    validate = ajv.compile({ ...schema, components: document["components"] });
    compiled.set(schema, validate);
  }
  return validate;
}

function errorsOf(validate: ValidateFunction, value: unknown): string[] {
  return validate(value) ? [] : (validate.errors ?? []).map((error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`);
}

/**
 * What contracts/openapi.yaml has against a body as the answer of an operation with a status; empty when it fits. An
 * answer the contract does not document is an error too.
 */
export function responseErrors(path: string, method: string, status: number, body: unknown): string[] {
  const documented = openapi["paths"]?.[path]?.[method.toLowerCase()]?.responses?.[String(status)];
  if (documented === undefined) return [`${method.toUpperCase()} ${path} documents no ${status} answer`];
  const content = resolve(openapi, documented).content ?? {};
  const media = content["application/json"] ?? content["application/problem+json"];
  if (media === undefined) return [`${method.toUpperCase()} ${path} ${status} documents no JSON body`];
  return errorsOf(validatorOf(openapiAjv, openapi, media.schema as object), body);
}

/** What contracts/asyncapi.yaml has against a message as one of its schemas, e.g. "CloudEventEnvelope". */
export function eventErrors(schemaName: string, event: unknown): string[] {
  const schema = asyncapi["components"]?.schemas?.[schemaName] as object | undefined;
  if (schema === undefined) return [`contracts/asyncapi.yaml has no schema ${schemaName}`];
  return errorsOf(validatorOf(asyncapiAjv, asyncapi, schema), event);
}
