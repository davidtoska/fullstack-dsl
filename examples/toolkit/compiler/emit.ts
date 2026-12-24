import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathKey, type GeneratedFile } from "./generator.ts";
import { stableStringify } from "./ir.ts";

/**
 * Writes a bundle of generated virtual files to disk.
 *
 * - `overwrite` files are owned by the generator and rewritten when their
 *   content changed.
 * - `scaffoldOnce` files are handwritten extension points: they are created
 *   when missing and never touched again.
 *
 * A manifest in the output directory remembers which `overwrite` files each
 * target wrote. That is how a file nobody generates any more is told apart
 * from one that somebody else put there.
 */

/** Written to the root of the output directory. Commit it together with the generated files. */
export const MANIFEST_FILE = ".fullstack-dsl.json";

export interface EmitOptions {
  /**
   * Delete stale files, but only those that still are exactly as they were
   * generated. Off by default: a leftover is reported, not removed.
   */
  readonly prune?: boolean;
  /**
   * Ids of the generators that ran (`GenerationBundle.targets`). Only needed
   * to notice that one of them no longer writes any file at all; otherwise the
   * files say which target they come from.
   */
  readonly targets?: readonly string[];
}

export interface EmitResult {
  readonly written: readonly string[];
  /**
   * Those of `written` that took the place of a file with other content, which
   * no earlier run had written: somebody else put it there.
   */
  readonly replaced: readonly string[];
  /** Already right. Files that git checked out with other line endings count as unchanged, and get theirs put back. */
  readonly unchanged: readonly string[];
  /** `scaffoldOnce` files that already existed and were left alone. */
  readonly preserved: readonly string[];
  /**
   * Files an earlier run wrote, that the same target no longer generates and
   * that are still there. With `prune`: those that were edited by hand, or that
   * a link takes out of the output directory.
   */
  readonly stale: readonly string[];
  /** Stale files that were deleted. Always empty without `prune`. */
  readonly removed: readonly string[];
}

interface ManifestEntry {
  readonly target: string;
  readonly sha256: string;
}

type Manifest = Record<string, ManifestEntry>;

/** Line endings are left out: they depend on how git checked the file out, not on what was generated. */
const lf = (content: string): string => content.replaceAll("\r\n", "\n");
const hash = (content: string): string => createHash("sha256").update(lf(content)).digest("hex");

function readManifest(root: string): Manifest {
  const path = join(root, MANIFEST_FILE);
  if (!existsSync(path)) return {};
  try {
    const { version, files } = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; files?: unknown };
    if (version === 1 && typeof files === "object" && files !== null) {
      const entries = Object.entries(files as Record<string, Partial<ManifestEntry> | null>);
      if (entries.every(([, e]) => typeof e?.target === "string" && typeof e.sha256 === "string")) return files as Manifest;
    }
  } catch {
    // Reported below, like any other content that is not a manifest.
  }
  throw new Error(`${path} is not a manifest this version can read. Restore it, or delete it; files that are no longer generated are then not reported.`);
}

export function writeGeneratedFiles(files: readonly GeneratedFile[], outDir: string, options: EmitOptions = {}): EmitResult {
  const root = resolve(outDir);
  const locate = (path: string): string | undefined => {
    const target = resolve(root, path);
    const inside = relative(root, target);
    return inside === "" || inside.startsWith("..") || isAbsolute(inside) ? undefined : target;
  };

  // Everything that can be wrong is found before the first file is written.
  const occupied = [...folders(root)].find((dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory() === false);
  if (occupied !== undefined) throw new Error(`The output cannot go below ${occupied}, which is a file and not a directory.`);
  const paths = new Set([MANIFEST_FILE, ...files.map((file) => pathKey(file.path))]);
  const targets = files.map((file) => {
    const target = locate(file.path);
    if (target === undefined) throw new Error(`Generated file path "${file.path}" escapes the output directory.`);
    if (pathKey(file.path) === MANIFEST_FILE) throw new Error(`Generated file path "${file.path}" is reserved for the manifest.`);
    if (statSync(target, { throwIfNoEntry: false })?.isDirectory() === true) throw new Error(`Generated file path "${file.path}" is a directory in ${root}.`);
    for (const dir of folders(dirname(target), root)) {
      const name = relative(root, dir).replaceAll("\\", "/");
      if (paths.has(pathKey(name))) throw new Error(`Generated file path "${file.path}" lies below "${name}", which is a generated file itself.`);
      if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() === false) throw new Error(`Generated file path "${file.path}" needs the directory "${name}", but there is a file of that name in ${root}. Move the file, or delete it if an earlier run made it.`);
    }
    return { file, target };
  });
  const previous = readManifest(root);
  const known = new Set(Object.keys(previous).map(pathKey));

  const written: string[] = [];
  const replaced: string[] = [];
  const unchanged: string[] = [];
  const preserved: string[] = [];
  const stale: string[] = [];
  const removed: string[] = [];
  const manifest: Manifest = {};

  for (const { file, target } of targets) {
    if (file.mode === "overwrite") manifest[file.path] = { target: file.target ?? "", sha256: hash(file.content) };
    const existing = existsSync(target) ? readFileSync(target, "utf8") : undefined;
    if (existing !== undefined && file.mode === "scaffoldOnce") {
      preserved.push(file.path);
      continue;
    }
    if (existing !== file.content) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content, "utf8");
    }
    if (existing !== undefined && lf(existing) === lf(file.content)) unchanged.push(file.path);
    else {
      written.push(file.path);
      if (existing !== undefined && !known.has(pathKey(file.path))) replaced.push(file.path);
    }
  }

  const ran = new Set([...(options.targets ?? []), ...files.map((f) => f.target ?? "")]);
  // By key, so that a file whose name only changed case is not deleted right after it was written.
  const current = new Set(files.map((f) => pathKey(f.path)));
  for (const [path, entry] of Object.entries(previous)) {
    if (current.has(pathKey(path))) continue;
    const target = locate(path);
    if (target === undefined || statSync(target, { throwIfNoEntry: false })?.isFile() !== true) continue;
    if (ran.has(entry.target)) {
      if (options.prune === true && isWithin(root, target) && hash(readFileSync(target, "utf8")) === entry.sha256) {
        rmSync(target);
        removeEmptyParents(root, target);
        removed.push(path);
        continue;
      }
      stale.push(path);
    }
    // Remembered until it is gone, also when its target was not run this time.
    manifest[path] = entry;
  }

  const content = `${stableStringify({ version: 1, files: manifest }, 2)}\n`;
  const manifestPath = join(root, MANIFEST_FILE);
  if (!existsSync(manifestPath) || readFileSync(manifestPath, "utf8") !== content) {
    mkdirSync(root, { recursive: true });
    writeFileSync(manifestPath, content, "utf8");
  }

  return { written, replaced, unchanged, preserved, stale: stale.sort(), removed: removed.sort() };
}

/** A directory and those it is in, from the inside out, down to but not including `end`. */
function* folders(dir: string, end?: string): Generator<string> {
  for (let at = dir; at !== end; at = dirname(at)) {
    yield at;
    if (dirname(at) === at) return;
  }
}

/** Whether a file really is where its path says. A linked directory can lead anywhere, and what is there is not ours to delete. */
const isWithin = (root: string, target: string): boolean => realpathSync(target) === join(realpathSync(root), relative(root, target));

function removeEmptyParents(root: string, file: string): void {
  for (let dir = dirname(file); dir !== root; dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      return; // Not empty, or in use: either way it is not ours to remove.
    }
  }
}
