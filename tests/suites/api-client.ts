import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

/** What is wrong with a value according to a schema of the document. */
export function mismatches(document: Json, schema: Json, value: Json, at = "$"): string[] {
  if (schema.$ref !== undefined) return mismatches(document, document.components.schemas[schema.$ref.split("/").pop()], value, at);
  if (schema.anyOf !== undefined) {
    const tried = schema.anyOf.map((s: Json) => mismatches(document, s, value, at));
    return tried.some((found: string[]) => found.length === 0) ? [] : tried[0];
  }
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
  const types: string[] = schema.type === undefined ? [] : [schema.type].flat();
  if (types.length > 0 && !types.includes(actual) && !(actual === "integer" && types.includes("number"))) return [`${at} is ${actual}, not ${types.join(" or ")}`];
  if (value === null) return [];
  const out: string[] = [];
  if (schema.enum !== undefined && !schema.enum.includes(value)) out.push(`${at} is ${JSON.stringify(value)}, not one of ${schema.enum.join(", ")}`);
  if (schema.format === "date-time" && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(value)) out.push(`${at} is no date-time: ${value}`);
  if (schema.format === "date" && !/^\d{4}-\d\d-\d\d$/.test(value)) out.push(`${at} is no date: ${value}`);
  if (schema.format === "uuid" && !/^[0-9a-f-]{36}$/.test(value)) out.push(`${at} is no uuid: ${value}`);
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) out.push(`${at} does not match ${schema.pattern}: ${value}`);
  if (actual === "array" && schema.items !== undefined) value.forEach((item: Json, i: number) => out.push(...mismatches(document, schema.items, item, `${at}[${i}]`)));
  if (actual === "object" && schema.properties !== undefined) {
    for (const name of schema.required ?? []) if (!(name in value)) out.push(`${at}.${name} is missing`);
    for (const [name, item] of Object.entries(value)) {
      if (schema.properties[name] === undefined) out.push(`${at}.${name} is not in the contract`);
      else out.push(...mismatches(document, schema.properties[name], item, `${at}.${name}`));
    }
  }
  return out;
}

export interface Answer {
  readonly status: number;
  readonly body: Json;
  readonly headers: Headers;
}

/** A program that uses the API, and checks every answer against the contract. */
export class Client {
  cookie = "";
  readonly origin: string;
  readonly document: Json;
  constructor(origin: string, document: Json) {
    this.origin = origin;
    this.document = document;
  }

  /** The documented operation for a request, the most literal path first. */
  private operation(method: string, path: string): Json {
    const parts = path.split("/");
    const literal = (template: string): number => template.split("/").filter((s) => !s.startsWith("{")).length;
    const found = Object.keys(this.document.paths)
      .filter((t) => t.split("/").length === parts.length && t.split("/").every((s, i) => s.startsWith("{") || s === parts[i]))
      .sort((a, b) => literal(b) - literal(a))
      .find((t) => this.document.paths[t][method.toLowerCase()] !== undefined);
    return found === undefined ? undefined : this.document.paths[found][method.toLowerCase()];
  }

  async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const response = await fetch(new URL(path, this.origin), {
      method,
      redirect: "manual",
      headers: { ...(this.cookie !== "" ? { cookie: this.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
    for (const line of response.headers.getSetCookie()) this.cookie = line.split(";")[0] ?? "";
    const text = await response.text();
    const type = response.headers.get("content-type") ?? "";
    const parsed = type.includes("json") ? JSON.parse(text) : text;

    const operation = this.operation(method, path.split("?")[0] ?? path);
    if (operation !== undefined) {
      const documented = operation.responses[String(response.status)] ?? operation.responses["default"];
      const undocumented = operation.responses[String(response.status)] === undefined && ![400, 413, 415].includes(response.status) && parsed?.code !== "cross_origin";
      assert.ok(!undocumented, `${method} ${path} answered ${response.status}, which the contract does not mention: ${text}`);
      const media = documented.content?.[type.split(";")[0] ?? ""];
      if (documented.content === undefined) assert.equal(text, "");
      else assert.ok(media, `${method} ${path} answered with ${type}`);
      if (type.includes("json")) assert.deepEqual(mismatches(this.document, media.schema, parsed), [], `${method} ${path}`);
    }
    return { status: response.status, body: parsed, headers: response.headers };
  }

  get = (path: string): Promise<Answer> => this.call("GET", path);
  post = (path: string, body?: unknown): Promise<Answer> => this.call("POST", path, body);
  put = (path: string, body: unknown, headers?: Record<string, string>): Promise<Answer> => this.call("PUT", path, body, headers);
  delete = (path: string): Promise<Answer> => this.call("DELETE", path);

  async signIn(email: string, password: string): Promise<this> {
    const { status, body } = await this.post("/api/session", { email, password });
    assert.equal(status, 200, JSON.stringify(body));
    return this;
  }
}

export const contractOf = (dir: string): Json => JSON.parse(readFileSync(join(dir, "openapi.json"), "utf8"));
export const errorsOf = (answer: Answer): [string, string][] => (answer.body.errors ?? []).map((e: Json) => [e.field, e.code]);
export const discard = (dir: string): void => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
};
export const ORIGIN = "http://localhost:5173";
