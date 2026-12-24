import type { AppSpec } from "../../../../src/dsl/level-1-spec/app.ts";

export type { AppMetadata, AppSpec } from "../../../../src/dsl/level-1-spec/app.ts";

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
