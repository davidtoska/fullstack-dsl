import { createHash } from "node:crypto";
import { error, type Diagnostic } from "../core/diagnostics.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";
import { attachAuthoringLayer, authoringLayerOf } from "../core/origins.ts";
import { resolveModel } from "./resolve.ts";
import { validateApp } from "./validate.ts";
import type { AppIR, CompileResult, ParseIRResult } from "../../../src/compiler/ir.ts";

export type { AppIR, CompileResult, ParseIRResult } from "../../../src/compiler/ir.ts";

/**
 * Canonical Intermediate Representation (IR).
 *
 * `compileToIR` validates an `AppSpec`, normalizes optional sections into a
 * deterministic, JSON-serializable `AppIR` document, and computes a stable
 * SHA-256 content hash for caching, drift detection, and reproducible builds.
 *
 * Target generators (Go, Elm, Rust, Postgres, OpenAPI, React, etc.) consume
 * ONLY `AppIR`—never the authoring TypeScript source directly.
 */

/**
 * Generators read exactly this version. It is raised whenever a document
 * written before could be read wrongly after: a member removed, renamed, given
 * another meaning, or newly relied upon. A new optional member does not count.
 */
export const IR_VERSION = "0.3.0";

/**
 * Deterministic JSON serialization with sorted object keys so identical specs
 * always produce the exact same hash and IR snapshot.
 */
export function stableStringify(value: unknown, space?: number): string {
  const normalize = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") {
      return v;
    }
    if (Array.isArray(v)) {
      return v.map(normalize);
    }
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(v as Record<string, unknown>).sort()) {
      const entry = (v as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = normalize(entry);
      }
    }
    return sorted;
  };
  return JSON.stringify(normalize(value), null, space);
}

/**
 * The value as it is after a trip through the canonical JSON. Compiled in this
 * form, a generator cannot see (and come to depend on) anything that the
 * document on disk does not have, such as the order keys were written in.
 */
const canonical = <T>(value: T): T => JSON.parse(stableStringify(value)) as T;

const contentHashOf = ({ spec, resolved }: Pick<AppIR, "spec" | "resolved">): string =>
  createHash("sha256").update(stableStringify({ resolved, spec })).digest("hex");

/** Reads an IR document (`app.ir.json`) back, and refuses one that is of another version or was changed after it was compiled. */
export function parseIR(json: string): ParseIRResult {
  const refuse = (...problem: Parameters<typeof error>): ParseIRResult => ({ ok: false, diagnostics: [error(...problem)] });
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (cause) {
    return refuse("IR_INVALID", "", `The IR document is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  const isObject = (x: unknown): x is object => typeof x === "object" && x !== null && !Array.isArray(x);
  if (!isObject(value)) return refuse("IR_INVALID", "", "The IR document is not a JSON object.");
  const ir = value as AppIR;
  if (ir.irVersion !== IR_VERSION) return { ok: false, diagnostics: [irVersionError(ir.irVersion)] };
  if (!isObject(ir.spec) || !isObject(ir.resolved)) return refuse("IR_INVALID", "", 'The IR document lacks "spec" or "resolved".');
  if (contentHashOf(ir) !== ir.contentHash) {
    return refuse("IR_HASH_MISMATCH", "contentHash", "The IR document does not match its own hash; it was changed after it was compiled.", "Change the specification and compile it again.");
  }
  return { ok: true, ir };
}

export const irVersionError = (found: unknown): Diagnostic =>
  error(
    "IR_VERSION_UNSUPPORTED",
    "irVersion",
    `The IR document has version ${JSON.stringify(found) ?? "none"}, and this version of the compiler reads ${IR_VERSION}.`,
    "Compile the specification again.",
  );

export function compileToIR(spec: AppSpec): CompileResult {
  const validation = validateApp(spec);
  if (!validation.valid) {
    return { ok: false, diagnostics: validation.diagnostics };
  }

  const normalizedSpec = canonical({
    dslVersion: spec.dslVersion,
    app: spec.app,
    i18n: spec.i18n,
    enums: spec.enums ?? {},
    structs: spec.structs ?? {},
    entities: spec.entities,
    dtos: spec.dtos,
    stateMachines: spec.stateMachines ?? {},
    hooks: spec.hooks ?? {},
    errors: spec.errors ?? {},
    operations: spec.operations,
    security: spec.security,
    async: {
      events: spec.async?.events ?? {},
      jobs: spec.async?.jobs ?? {},
      schedules: spec.async?.schedules ?? {},
      emailTemplates: spec.async?.emailTemplates ?? {},
      externalPorts: spec.async?.externalPorts ?? {},
    },
    ui: spec.ui,
  } satisfies AppIR["spec"]);
  const resolved = canonical(resolveModel(spec));

  const ir: AppIR = {
    irVersion: IR_VERSION,
    contentHash: contentHashOf({ spec: normalizedSpec, resolved }),
    resolved,
    spec: normalizedSpec,
  };
  // Kept beside the IR, not in it, so that what a generator reports can be traced to what the author wrote.
  const layer = authoringLayerOf(spec);
  if (layer !== undefined) attachAuthoringLayer(ir, layer);

  return { ok: true, ir, warnings: validation.warnings };
}
