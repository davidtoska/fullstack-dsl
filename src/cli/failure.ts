import { relative } from "node:path";
import { error, type Diagnostic } from "../core/diagnostics.ts";

/** What the process exits with. A script can tell "fix the specification" from "fix the command" and "the tool broke". */
export const EXIT = { ok: 0, spec: 1, usage: 2, load: 3, internal: 4 } as const;

/** How far a run came. In the JSON output it says where the run ended. */
export type Stage = "usage" | "init" | "load" | "typecheck" | "compile" | "print" | "generate" | "write";

/** A place in a file on disk. Lines and columns count from 1. */
export interface Place {
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
}

/** A diagnostic that knows its place in a file, and not only in the specification. */
export interface PlacedDiagnostic extends Diagnostic, Partial<Place> {}

/** Ends the run with diagnostics that have been worded for the user. `cause` is what --debug shows. */
export class Failure extends Error {
  readonly exitCode: number;
  readonly diagnostics: readonly PlacedDiagnostic[];

  constructor(exitCode: number, diagnostics: readonly PlacedDiagnostic[], cause?: unknown) {
    super(diagnostics[0]?.message ?? "failed", { cause });
    this.exitCode = exitCode;
    this.diagnostics = diagnostics;
  }
}

export const usageFailure = (code: string, path: string, message: string, hint?: string): Failure => new Failure(EXIT.usage, [error(code, path, message, hint)]);

/** `app.ts:12:5`, from where the command was run when the file is below it. */
export function placeText({ file, line, column }: Place): string {
  const near = relative(process.cwd(), file);
  const shown = (near === "" || near.startsWith("..") ? file : near).replaceAll("\\", "/");
  return [shown, line, line === undefined ? undefined : column].filter((part) => part !== undefined).join(":");
}

export const placed = (code: string, place: Place, message: string, hint?: string): PlacedDiagnostic => ({ ...error(code, placeText(place), message, hint), ...place });
