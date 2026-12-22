import { createHash } from "node:crypto";
import type { Diagnostic } from "../core/diagnostics.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";
import { attachAuthoringLayer, authoringLayerOf } from "../core/origins.ts";
import { resolveModel, type ResolvedModel } from "./resolve.ts";
import { validateApp } from "./validate.ts";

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

export const IR_VERSION = "0.2.0";

export interface AppIR {
  /**
   * Version of the IR document layout.
   * - 0.1.0: normalized `spec` only.
   * - 0.2.0: adds `resolved` (trait fields, DTO wire shapes, expanded actions, effective access rules).
   */
  readonly irVersion: typeof IR_VERSION;
  /** SHA-256 of the canonical `spec`; `resolved` is derived from it deterministically. */
  readonly contentHash: string;
  /** Implications of the spec spelled out once, so every generator agrees on them. */
  readonly resolved: ResolvedModel;
  readonly spec: {
    readonly dslVersion: "0.1.0";
    readonly app: AppSpec["app"];
    readonly i18n: AppSpec["i18n"];
    readonly enums: NonNullable<AppSpec["enums"]>;
    readonly structs: NonNullable<AppSpec["structs"]>;
    readonly entities: AppSpec["entities"];
    readonly dtos: AppSpec["dtos"];
    readonly stateMachines: NonNullable<AppSpec["stateMachines"]>;
    readonly hooks: NonNullable<AppSpec["hooks"]>;
    readonly errors: NonNullable<AppSpec["errors"]>;
    readonly operations: AppSpec["operations"];
    readonly security: AppSpec["security"];
    readonly async: {
      readonly events: NonNullable<NonNullable<AppSpec["async"]>["events"]>;
      readonly jobs: NonNullable<NonNullable<AppSpec["async"]>["jobs"]>;
      readonly schedules: NonNullable<NonNullable<AppSpec["async"]>["schedules"]>;
      readonly emailTemplates: NonNullable<NonNullable<AppSpec["async"]>["emailTemplates"]>;
      readonly externalPorts: NonNullable<NonNullable<AppSpec["async"]>["externalPorts"]>;
    };
    readonly ui: AppSpec["ui"];
  };
}

export type CompileResult =
  | { readonly ok: true; readonly ir: AppIR; readonly warnings: readonly Diagnostic[] }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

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

export function compileToIR(spec: AppSpec): CompileResult {
  const validation = validateApp(spec);
  if (!validation.valid) {
    return { ok: false, diagnostics: validation.diagnostics };
  }

  const normalizedSpec: AppIR["spec"] = {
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
  };

  const canonical = stableStringify(normalizedSpec);
  const contentHash = createHash("sha256").update(canonical).digest("hex");

  const ir: AppIR = {
    irVersion: IR_VERSION,
    contentHash,
    resolved: resolveModel(normalizedSpec),
    spec: normalizedSpec,
  };
  // Kept beside the IR, not in it, so that what a generator reports can be traced to what the author wrote.
  const layer = authoringLayerOf(spec);
  if (layer !== undefined) attachAuthoringLayer(ir, layer);

  return { ok: true, ir, warnings: validation.warnings };
}
