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
