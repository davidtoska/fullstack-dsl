import { plan } from "./app";
import type { Kind } from "./plan";

/** Talking to the server: the JSON API that `openapi.json` describes. */

declare global {
  interface Window {
    /** From config.js. */
    API_ORIGIN?: string;
  }
}

/** A record as the server gave it. Which properties it has depends on who is asking. */
export type Rec = Readonly<Record<string, unknown>>;
export type Values = Readonly<Record<string, string>>;

export interface Listed {
  readonly items: readonly Rec[];
  readonly nextCursor?: string | null;
  readonly total?: number;
}

export interface Session {
  readonly user: { readonly name: string };
  readonly roles: readonly string[];
  readonly permissions: Readonly<Record<string, unknown>>;
  readonly mustChangePassword: boolean;
}

/** An RFC 9457 problem document. Status 0 is when no usable answer came. */
export class Problem extends Error {
  readonly status: number;
  readonly fields: Readonly<Record<string, string>>;

  constructor(status: number, detail: string, fields: Readonly<Record<string, string>> = {}) {
    super(detail);
    this.status = status;
    this.fields = fields;
  }
}

/** The session is a cookie, which goes along to another origin only when asked for. */
export async function call<T>(method: string, url: string, body?: unknown, headers: Readonly<Record<string, string>> = {}): Promise<T> {
  let response: Response;
  let answer: unknown;
  try {
    response = await fetch((window.API_ORIGIN ?? "") + url, {
      method,
      credentials: "include",
      headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    answer = text === "" ? null : JSON.parse(text);
  } catch {
    throw new Problem(0, plan.words.failed);
  }
  if (response.ok) return answer as T;
  const { detail, title, errors } = (answer ?? {}) as { detail?: string; title?: string; errors?: { field: string; message: string }[] };
  throw new Problem(response.status, detail ?? title ?? plan.words.failed, Object.fromEntries((errors ?? []).map((error) => [error.field, error.message])));
}

export const asProblem = (cause: unknown): Problem => (cause instanceof Problem ? cause : new Problem(0, plan.words.failed));

function money({ amountMinor, currency }: { readonly amountMinor: number; readonly currency: string }): string {
  const decimals = ["CLP", "ISK", "JPY", "KRW", "VND"].includes(currency) ? 0 : ["BHD", "JOD", "KWD", "OMR", "TND"].includes(currency) ? 3 : 2;
  return `${(amountMinor / 10 ** decimals).toFixed(decimals)} ${currency}`;
}

/** A value as it stands in a control. Moments are in UTC, and the label says so. */
export function typed(kind: Kind, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (kind === "money") return money(value as Parameters<typeof money>[0]);
  return kind === "datetime" ? String(value).slice(0, 16) : String(value);
}

/** A value as it is read. */
export const shown = (kind: Kind, value: unknown): string => {
  const text = typed(kind, value);
  return kind === "datetime" && text !== "" ? `${text.replace("T", " ")} UTC` : text;
};

/** What was typed, as the API takes it. What makes no sense is sent as it is, and the server says what is wrong. */
export function encode(kind: Kind, text: string): unknown {
  if (kind === "bool") return text === "true";
  if (kind === "number") return Number.isFinite(Number(text)) ? Number(text) : text;
  if (kind === "datetime") return text.length === 16 ? `${text}:00Z` : text;
  return text;
}
