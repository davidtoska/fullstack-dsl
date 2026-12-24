import type { CompactEntity } from "./types.ts";
import type { ScreenPart } from "../../../../src/dsl/level-2-compact/client.ts";

export type { ScreenPart, CompactScreens, CompactServerEntity, ClientExtension, CompactServer, CompactClient, CompactSystem, CheckCompactServer, RoleNames, EntitiesWith, ScreensFor, CompactClientFor } from "../../../../src/dsl/level-2-compact/client.ts";

/**
 * One system in the compact form: `CompactApp` divided in two.
 *
 * The server keeps what an entity is and who may do what with it. How it is
 * listed, shown and edited is said by each client for itself, so a customer
 * portal and a back office can show the same ticket differently.
 */

/** The parts of an entity that are about showing it. Kept as a value, because the expansion divides by it too. */
export const SCREEN_PARTS = ["screens", "path", "list", "filters", "empty", "detail", "subtitle", "summary", "related", "form", "newLabel", "menu"] as const satisfies readonly (keyof CompactEntity)[];
