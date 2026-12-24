import type { Diagnostic } from "./diagnostics.ts";

/**
 * Where a specification came from, when something wrote it for the author.
 *
 * A layer above the format (the compact form is one) expands what the author
 * wrote into an ordinary `AppSpec`. The validator and the generators only see
 * the expanded specification, so on their own they would report problems in
 * places the author never wrote: `dtos.CustomerWrite`, `ui.views.customerList`.
 * The layer therefore records, for each part it produces, the path of what it
 * was produced from, and diagnostics are moved back along those records.
 *
 * The records travel beside the specification, not in it: the expanded
 * specification, and with it the IR and its hash, are the same whichever way
 * they were written.
 */

export interface AuthoringLayer {
  /** For example "compact". */
  readonly name: string;
  /** Path in the expanded specification -> path in what the author wrote. Applies to everything below it. */
  readonly origins: ReadonlyMap<string, string>;
  /** Problems the layer found itself, in something that has no place in the expanded specification. */
  readonly diagnostics: readonly Diagnostic[];
  /**
   * Rewords a diagnostic that has been moved, when its advice is given in
   * terms of the expanded specification ("add a row policy") and the layer has
   * its own way of saying the same thing.
   */
  readonly rephrase?: (diagnostic: Diagnostic) => Diagnostic;
  /** It only moved things to another address (one client of a system); what it moved is not said to be expanded. */
  readonly renames?: true;
  /** The layer above, when what this one expanded was itself written by a layer. */
  readonly above?: AuthoringLayer;
  /** Nothing was expanded, because what the author wrote has the wrong shape: the specification is empty, and `diagnostics` are the whole answer. */
  readonly standIn?: true;
  /** What this layer was given to expand, so that the level it is written in can be shown. */
  readonly source?: object;
}

// Held by the process, not by this module: a command line installed globally and a specification
// that imports the library from its own node_modules are two copies that must find the same records.
const REGISTRY = Symbol.for("fullstack-dsl.authoring-layers");
const shared = globalThis as { [REGISTRY]?: WeakMap<object, AuthoringLayer> };
const layers = (shared[REGISTRY] ??= new WeakMap<object, AuthoringLayer>());

/** Records how `spec` was produced. Kept for as long as that very object is. */
export function attachAuthoringLayer<T extends object>(spec: T, layer: AuthoringLayer): T {
  layers.set(spec, layer);
  return spec;
}

export function authoringLayerOf(spec: object): AuthoringLayer | undefined {
  return layers.get(spec);
}

/** Splits `a.b[2].c` into `a`, `b`, `[2]`, `c`. */
const segments = (path: string): string[] => path.match(/[^.[\]]+|\[[^\]]*\]/g) ?? [];

/**
 * The authored path for a path in the expanded specification: the longest
 * recorded prefix decides, and whatever follows it is carried over when the
 * record is for the same kind of thing (an entity stays an entity), and
 * dropped when the part was derived from something of another shape.
 */
export function authoredPath(path: string, layer: AuthoringLayer): string | undefined {
  const parts = segments(path);
  for (let length = parts.length; length > 0; length -= 1) {
    const prefix = join(parts.slice(0, length));
    const origin = layer.origins.get(prefix);
    if (origin === undefined) continue;
    if (!origin.endsWith("…")) return origin;
    return join([...segments(origin.slice(0, -1)), ...parts.slice(length)]);
  }
  return undefined;
}

const join = (parts: readonly string[]): string => parts.reduce((path, part) => (part.startsWith("[") || path === "" ? `${path}${part}` : `${path}.${part}`), "");

/**
 * Moves diagnostics back to what the author wrote. One that has no record is
 * left where it is. Takes the layer, or the specification it is attached to.
 */
export function relocateDiagnostics(diagnostics: readonly Diagnostic[], from: AuthoringLayer | object | undefined): readonly Diagnostic[] {
  const layer = from !== undefined && "origins" in from && from.origins instanceof Map ? (from as AuthoringLayer) : from !== undefined ? authoringLayerOf(from) : undefined;
  if (layer === undefined) return diagnostics;
  return diagnostics.map((diagnostic) => (diagnostic.expandedPath !== undefined ? diagnostic : climb(diagnostic, layer)));
}

/** One layer at a time, to the one the author wrote in. `expandedPath` stays the place in the full specification. */
function climb(diagnostic: Diagnostic, layer: AuthoringLayer): Diagnostic {
  const authored = authoredPath(diagnostic.path, layer);
  const moved =
    authored === undefined || authored === diagnostic.path
      ? diagnostic
      : { ...diagnostic, path: authored, ...(layer.renames === true ? {} : { expandedPath: diagnostic.expandedPath ?? diagnostic.path }) };
  const reworded = layer.rephrase?.(moved) ?? moved;
  return layer.above === undefined ? reworded : climb(reworded, layer.above);
}

/**
 * Joins two expansions that ran one after the other: `upper` wrote what
 * `lower` expanded. Problems `lower` found itself are moved up as well.
 */
export function stackLayers(lower: AuthoringLayer, upper: AuthoringLayer): AuthoringLayer {
  return { ...lower, above: upper, diagnostics: [...upper.diagnostics, ...lower.diagnostics.map((diagnostic) => climb(diagnostic, upper))] };
}
