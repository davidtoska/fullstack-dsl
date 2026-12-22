import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { GeneratedFile } from "./generator.ts";

/**
 * Writes a bundle of generated virtual files to disk.
 *
 * - `overwrite` files are owned by the generator and rewritten when their
 *   content changed.
 * - `scaffoldOnce` files are handwritten extension points: they are created
 *   when missing and never touched again.
 */

export interface EmitResult {
  readonly written: readonly string[];
  readonly unchanged: readonly string[];
  /** `scaffoldOnce` files that already existed and were left alone. */
  readonly preserved: readonly string[];
}

export function writeGeneratedFiles(files: readonly GeneratedFile[], outDir: string): EmitResult {
  const root = resolve(outDir);
  const written: string[] = [];
  const unchanged: string[] = [];
  const preserved: string[] = [];

  for (const file of files) {
    const target = resolve(root, file.path);
    const inside = relative(root, target);
    if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
      throw new Error(`Generated file path "${file.path}" escapes the output directory.`);
    }
    const exists = existsSync(target);
    if (exists && file.mode === "scaffoldOnce") {
      preserved.push(file.path);
      continue;
    }
    if (exists && readFileSync(target, "utf8") === file.content) {
      unchanged.push(file.path);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content, "utf8");
    written.push(file.path);
  }

  return { written, unchanged, preserved };
}
