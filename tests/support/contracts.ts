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

export interface DocumentedBody {
  /** The operation with "request" or its status, e.g. "listAuditEntries 200". */
  where: string;
  /** Undefined for a request body. */
  status?: number;
  schema: object;
  /** What the contract shows for it, named or not. */
  examples: unknown[];
}

/** Every JSON body contracts/openapi.yaml documents, a shared answer once per operation that gives it. */
export function documentedBodies(): DocumentedBody[] {
  const found: DocumentedBody[] = [];
  const collect = (where: string, holder: any, status?: number): void => {
    for (const [type, media] of Object.entries<any>(resolve(openapi, holder)?.content ?? {})) {
      if (!type.endsWith("json")) continue;
      const examples = media.examples ? Object.values<any>(media.examples).map((example) => example.value) : "example" in media ? [media.example] : [];
      found.push({ where, schema: media.schema, examples, ...(status === undefined ? {} : { status }) });
    }
  };
  for (const operation of Object.values<any>(openapi["paths"]).flatMap((item) => Object.values<any>(item))) {
    collect(`${operation.operationId} request`, operation.requestBody);
    for (const [status, response] of Object.entries(operation.responses)) collect(`${operation.operationId} ${status}`, response, Number(status));
  }
  return found;
}

/** What contracts/openapi.yaml has against a value as one of its schemas. */
export const schemaErrors = (schema: object, value: unknown): string[] => errorsOf(validatorOf(openapiAjv, openapi, schema), value);

/** What contracts/asyncapi.yaml has against a message as one of its schemas, e.g. "CloudEventEnvelope". */
export function eventErrors(schemaName: string, event: unknown): string[] {
  const schema = asyncapi["components"]?.schemas?.[schemaName] as object | undefined;
  if (schema === undefined) return [`contracts/asyncapi.yaml has no schema ${schemaName}`];
  return errorsOf(validatorOf(asyncapiAjv, asyncapi, schema), event);
}
