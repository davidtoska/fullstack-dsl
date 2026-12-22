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

export function error(code: string, path: string, message: string, hint?: string): Diagnostic {
  return hint !== undefined
    ? { severity: "error", code, path, message, hint }
    : { severity: "error", code, path, message };
}

export function warning(code: string, path: string, message: string, hint?: string): Diagnostic {
  return hint !== undefined
    ? { severity: "warning", code, path, message, hint }
    : { severity: "warning", code, path, message };
}

export function info(code: string, path: string, message: string, hint?: string): Diagnostic {
  return hint !== undefined
    ? { severity: "info", code, path, message, hint }
    : { severity: "info", code, path, message };
}

export function formatDiagnostics(diagnostics: readonly Diagnostic[]): string {
  if (diagnostics.length === 0) {
    return "No diagnostics.";
  }
  return diagnostics
    .map((d) => {
      const prefix = `[${d.severity.toUpperCase()} ${d.code}] ${d.path}: ${d.message}`;
      const expanded = d.expandedPath !== undefined ? `\n  expands to: ${d.expandedPath}` : "";
      return d.hint ? `${prefix}${expanded}\n  hint: ${d.hint}` : `${prefix}${expanded}`;
    })
    .join("\n");
}
