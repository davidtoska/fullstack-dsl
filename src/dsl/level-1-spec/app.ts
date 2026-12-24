import type { I18nConfig, LocalizedText } from "../../core/locale.ts";
import type { EnumDef, StructDef } from "../../core/types.ts";
import type { DomainErrorDef, OperationDef } from "./api.ts";
import type { AsyncConfig } from "./async.ts";
import type { DtoDef } from "./dto.ts";
import type { EntityDef } from "./entity.ts";
import type { CustomHookDef, StateMachineDef } from "./logic.ts";
import type { SecurityConfig } from "./security.ts";
import type { UiConfig } from "./view.ts";

/**
 * Root Fullstack Application Specification (`AppSpec`).
 *
 * A single `AppSpec` is the complete, implementation-independent source of
 * truth for data models, DTOs, business logic, API contracts, security,
 * asynchronous workflows, and client views.
 */

export interface AppMetadata {
  readonly id: string;
  readonly name: LocalizedText;
  readonly version: string;
  readonly description?: LocalizedText;
}

export interface AppSpec {
  readonly dslVersion: "0.1.0";
  readonly app: AppMetadata;
  readonly i18n: I18nConfig;
  readonly enums?: Readonly<Record<string, EnumDef>>;
  readonly structs?: Readonly<Record<string, StructDef>>;
  readonly entities: Readonly<Record<string, EntityDef>>;
  readonly dtos: Readonly<Record<string, DtoDef>>;
  readonly stateMachines?: Readonly<Record<string, StateMachineDef>>;
  readonly hooks?: Readonly<Record<string, CustomHookDef>>;
  readonly errors?: Readonly<Record<string, DomainErrorDef>>;
  readonly operations: Readonly<Record<string, OperationDef>>;
  readonly security: SecurityConfig;
  readonly async?: AsyncConfig;
  readonly ui: UiConfig;
}

const REQUIRED_SECTIONS = ["app", "i18n", "entities", "dtos", "operations", "security", "ui"] as const satisfies readonly (keyof AppSpec)[];

/**
 * Authoring entry point with full literal inference and DSL version stamping.
 *
 * A section that was left out is still there, holding nothing: an incomplete
 * specification is recognised as one, and what it lacks is reported when it is
 * compiled.
 */
export function defineApp<const TSpec extends Omit<AppSpec, "dslVersion">>(
  spec: TSpec,
): TSpec & { readonly dslVersion: "0.1.0" } {
  const missing = REQUIRED_SECTIONS.filter((section) => !Object.hasOwn(spec ?? {}, section));
  return {
    dslVersion: "0.1.0",
    ...Object.fromEntries(missing.map((section) => [section, undefined])),
    ...spec,
  };
}
