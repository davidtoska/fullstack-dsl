import type { Diagnostic } from "../../../src/core/diagnostics.ts";

export type { DiagnosticSeverity, Diagnostic } from "../../../src/core/diagnostics.ts";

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
