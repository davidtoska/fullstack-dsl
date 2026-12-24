/**
 * Structured compiler and validator diagnostics.
 *
 * Diagnostics are pure data so they can be rendered in a CLI, surfaced in an
 * IDE/LSP, or consumed by AI agents refining a specification.
 */

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface Diagnostic {
  readonly severity: DiagnosticSeverity;
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly hint?: string;
  /**
   * Set when the specification was produced by a layer above (for example the
   * compact form): `path` then points at what the author wrote, and this is
   * where the problem sits in the expanded specification.
   */
  readonly expandedPath?: string;
}
