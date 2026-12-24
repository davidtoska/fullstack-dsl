import type { FieldDef } from "../../core/types.ts";
import type { ScreenMode } from "../../../../src/dsl/level-2-compact/types.ts";

export type { CompactState, CompactTransition, CompactLifecycle, CompactVerb, CompactFieldAccess, CompactRule, SectionBreak, DetailFieldDef, CompactRelated, ScreenMode, CompactEntity, CompactRole, CompactMenuGroup, CompactExtension, CompactApp } from "../../../../src/dsl/level-2-compact/types.ts";

// ---------------------------------------------------------------------------
// Entity
// ---------------------------------------------------------------------------

export const SCREEN_MODES = ["auto", "written"] as const satisfies readonly ScreenMode[];

export type { FieldDef };
