import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeGeneratedFiles } from "../../compiler/emit.ts";
import { runSystemGenerators } from "../../compiler/generator.ts";
import { compileToIR } from "../../compiler/ir.ts";
import { compileSystem } from "../../compiler/system.ts";
import { relocateDiagnostics } from "../../core/origins.ts";
import { formatDiagnostics, type Diagnostic } from "../../core/diagnostics.ts";
import { goGenerator, type GoGeneratorOptions } from "../../generators/go/index.ts";
import type { AppSpec } from "../../dsl/level-1-spec/app.ts";
import type { SystemSpec } from "../../dsl/level-1-spec/client.ts";

/**
 * Generates, builds, starts, and drives a generated Go application.
 *
 * Shared by the demo script and the end-to-end tests. The application is only
 * ever spoken to over HTTP, the way a browser would: pages are fetched, forms
 * are posted, cookies are kept.
 */

// ---------------------------------------------------------------------------
// Toolchain
// ---------------------------------------------------------------------------

/** The Go toolchain to build with, or undefined when none is installed. */
export function findGo(): string | undefined {
  const local = process.env["LOCALAPPDATA"];
  const candidates = [
    "go",
    ...(local !== undefined ? [join(local, "Programs", "Go", "bin", "go.exe")] : []),
    "C:\\Program Files\\Go\\bin\\go.exe",
    "/usr/local/go/bin/go",
    "/opt/homebrew/bin/go",
  ];
  for (const candidate of candidates) {
    if (candidate !== "go" && !existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ["version"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return undefined;
}

export interface GeneratedApp {
  /** Directory holding the Go sources. */
  readonly dir: string;
  readonly diagnostics: readonly Diagnostic[];
}

/** Compiles a specification and writes the Go application below `outDir`. */
export function generateGoApp(spec: AppSpec, outDir: string, options: GoGeneratorOptions = {}): GeneratedApp {
  const compiled = compileToIR(spec);
  if (!compiled.ok) throw new Error(`The specification does not compile:\n${formatDiagnostics(compiled.diagnostics)}`);
  const output = goGenerator.generate(compiled.ir, options);
  const diagnostics = relocateDiagnostics(output.diagnostics ?? [], compiled.ir);
  if (diagnostics.some((d) => d.severity === "error")) {
    throw new Error(`The Go target cannot build this application:\n${formatDiagnostics(diagnostics)}`);
  }
  writeGeneratedFiles(output.files, outDir);
  return { dir: resolve(outDir, options.outDir ?? "app"), diagnostics };
}

/** The same for a system: one program that serves every client. */
export function generateGoSystem(spec: SystemSpec, outDir: string, options: GoGeneratorOptions = {}): GeneratedApp {
  const compiled = compileSystem(spec);
  if (!compiled.ok) throw new Error(`The system does not compile:\n${formatDiagnostics(compiled.diagnostics)}`);
  const { files, diagnostics } = runSystemGenerators(compiled, [{ generator: goGenerator, options }]);
  if (diagnostics.some((d) => d.severity === "error")) {
    throw new Error(`The Go target cannot build this system:\n${formatDiagnostics(diagnostics)}`);
  }
  writeGeneratedFiles(files, outDir);
  return { dir: resolve(outDir, options.outDir ?? "app"), diagnostics };
}

/** Builds the generated sources into one executable and returns its path. */
export function compileGoApp(go: string, appDir: string, name = "app"): string {
  const binary = join(appDir, process.platform === "win32" ? `${name}.exe` : name);
  const build = spawnSync(go, ["build", "-o", binary, "."], { cwd: appDir, encoding: "utf8" });
  if (build.status !== 0) {
    throw new Error(`go build failed in ${appDir}:\n${build.stderr}${build.stdout}${build.error?.message ?? ""}`);
  }
  return binary;
}

export interface RunningApp {
  /** For example `http://127.0.0.1:51234`. */
  readonly origin: string;
  /** Everything the server has logged so far. */
  log(): string;
  stop(): Promise<void>;
}

/** Starts the application and resolves once it accepts connections. */
export function startApp(binary: string, database: string, address = "127.0.0.1:0", flags: readonly string[] = []): Promise<RunningApp> {
  return new Promise((ready, failed) => {
    const child = spawn(binary, ["-addr", address, "-db", database, ...flags], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let settled = false;
    const exited = new Promise<void>((done) => child.once("exit", () => done()));
    const onOutput = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
      const match = /listening on (http:\/\/\S+)/.exec(output);
      if (match?.[1] === undefined || settled) return;
      settled = true;
      ready({
        origin: match[1],
        log: () => output,
        stop: async () => {
          child.kill();
          await exited;
        },
      });
    };
    child.stdout.on("data", onOutput);
    child.stderr.on("data", onOutput);
    child.once("error", (cause) => {
      settled = true;
      failed(cause);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      failed(new Error(`The application stopped before it was listening (exit code ${code}):\n${output}`));
    });
  });
}

// ---------------------------------------------------------------------------
// A browser without a window
// ---------------------------------------------------------------------------

export interface Page {
  readonly status: number;
  /** Path and query of the page finally shown, after redirects. */
  readonly path: string;
  readonly html: string;
}

export type FormFields = Readonly<Record<string, string | undefined>>;

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, name: string) => {
    if (name.startsWith("#x") || name.startsWith("#X")) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(Number.parseInt(name.slice(1), 10));
    return NAMED_ENTITIES[name] ?? whole;
  });
}

/** The text of a fragment of markup as a reader would see it. */
export function textOf(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

const attribute = (tag: string, name: string): string | undefined => {
  const match = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return match?.[1] === undefined ? undefined : decodeEntities(match[1]);
};

/** Keeps cookies between requests and follows redirects, like a browser tab. */
export class Browser {
  private readonly cookies = new Map<string, string>();
  readonly origin: string;

  constructor(origin: string) {
    this.origin = origin;
  }

  get(path: string): Promise<Page> {
    return this.request("GET", path, undefined, {});
  }

  /** Submits a form. `headers` lets a test pose as a request another site provoked. */
  post(path: string, fields: FormFields = {}, headers: Readonly<Record<string, string>> = {}): Promise<Page> {
    const body = new URLSearchParams();
    for (const [name, value] of Object.entries(fields)) if (value !== undefined) body.append(name, value);
    return this.request("POST", path, body, headers);
  }

  /** The value of a cookie the tab holds. */
  cookie(name: string): string | undefined {
    return this.cookies.get(name);
  }

  private async request(method: string, path: string, body: URLSearchParams | undefined, headers: Readonly<Record<string, string>>, hops = 0): Promise<Page> {
    if (hops > 5) throw new Error(`Too many redirects ending at ${path}`);
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await fetch(new URL(path, this.origin), {
      method,
      redirect: "manual",
      headers: { ...(cookie !== "" ? { cookie } : {}), ...headers },
      ...(body !== undefined ? { body } : {}),
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = line.split(";").map((part) => part.trim());
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      const expired = value === "" || attributes.some((a) => /^max-age=(0|-\d+)$/i.test(a));
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location !== null) {
      await response.arrayBuffer();
      return this.request("GET", location, undefined, {}, hops + 1);
    }
    return { status: response.status, path, html: await response.text() };
  }
}

// ---------------------------------------------------------------------------
// Reading a page
// ---------------------------------------------------------------------------

/** The page's content without the navigation around it. */
export function mainText(page: Page): string {
  const main = /<main[^>]*>([\s\S]*?)<\/main>/.exec(page.html);
  return textOf(main?.[1] ?? page.html);
}

/** The flash message shown after an action, or "". */
export function flash(page: Page): string {
  const match = /<p class="flash[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(page.html);
  return match?.[1] === undefined ? "" : textOf(match[1]);
}

/** Rows of every table on the page, each as the text of its cells. */
export function tableRows(page: Page): string[][] {
  const rows: string[][] = [];
  for (const body of page.html.matchAll(/<tbody>([\s\S]*?)<\/tbody>/g)) {
    for (const row of (body[1] ?? "").matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
      rows.push([...(row[1] ?? "").matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((cell) => textOf(cell[1] ?? "")));
    }
  }
  return rows;
}

/** The first cell of every table row: what a reader would call the list of records. */
export function listed(page: Page): string[] {
  return tableRows(page).map((row) => row[0] ?? "");
}

/** Labels of everything on the page that can be pressed, in order. */
export function buttons(page: Page): string[] {
  const main = /<main[^>]*>([\s\S]*?)<\/main>/.exec(page.html)?.[1] ?? page.html;
  const out: string[] = [];
  for (const match of main.matchAll(/<(button|summary|a)\b([^>]*)>([\s\S]*?)<\/\1>/g)) {
    const [, tag, attributes = "", inner = ""] = match;
    if (tag !== "button" && !/\sclass="btn\b/.test(attributes)) continue;
    out.push(textOf(inner));
  }
  return [...new Set(out)];
}

/** Links on the page: text -> href. */
export function links(page: Page): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of page.html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    const href = attribute(match[1] ?? "", "href");
    const label = textOf(match[2] ?? "");
    if (href !== undefined && !out.has(label)) out.set(label, href);
  }
  return out;
}

/** The address a form on the page posts to, chosen by how it ends. */
export function formAction(page: Page, ending: string): string | undefined {
  for (const match of page.html.matchAll(/<form\b([^>]*)>/g)) {
    const action = attribute(match[1] ?? "", "action");
    if (action !== undefined && action.endsWith(ending)) return action;
  }
  return undefined;
}

/** Choices of a select: label -> value. Prefers the form control with that field's id. */
export function choices(page: Page, field: string): Map<string, string> {
  const selects = [...page.html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/g)].filter((m) => attribute(m[1] ?? "", "name") === field);
  const chosen = selects.find((m) => attribute(m[1] ?? "", "id") === `f-${field}`) ?? selects[0];
  const out = new Map<string, string>();
  for (const option of (chosen?.[2] ?? "").matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/g)) {
    out.set(textOf(option[2] ?? ""), attribute(option[1] ?? "", "value") ?? "");
  }
  return out;
}

/**
 * What submitting a form unchanged would send: the current value of every
 * enabled control of the form that posts to `action`.
 */
export function formValues(page: Page, action: string = page.path.split("?")[0] ?? page.path): Record<string, string> {
  const values: Record<string, string> = {};
  for (const form of page.html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)) {
    if (attribute(form[1] ?? "", "action") !== action) continue;
    const body = form[2] ?? "";
    for (const input of body.matchAll(/<input\b([^>]*)>/g)) {
      const tag = input[1] ?? "";
      const name = attribute(tag, "name");
      const type = attribute(tag, "type") ?? "text";
      if (name === undefined || /\sdisabled\b/.test(tag)) continue;
      if ((type === "checkbox" || type === "radio") && !/\schecked\b/.test(tag)) continue;
      values[name] = attribute(tag, "value") ?? "";
    }
    for (const area of body.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/g)) {
      const name = attribute(area[1] ?? "", "name");
      if (name !== undefined && !/\sdisabled\b/.test(area[1] ?? "")) values[name] = decodeEntities(area[2] ?? "");
    }
    for (const select of body.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/g)) {
      const name = attribute(select[1] ?? "", "name");
      if (name === undefined || /\sdisabled\b/.test(select[1] ?? "")) continue;
      const options = [...(select[2] ?? "").matchAll(/<option\b([^>]*)>/g)].map((o) => o[1] ?? "");
      const chosen = options.find((o) => /\sselected\b/.test(o)) ?? options[0];
      values[name] = attribute(chosen ?? "", "value") ?? "";
    }
  }
  return values;
}

/** Whether a form control is shown but cannot be changed. */
export function isDisabled(page: Page, field: string): boolean {
  return new RegExp(`<(?:input|select|textarea)\\b[^>]*\\sname="${field}"[^>]*\\sdisabled\\b`).test(page.html);
}

/** The value of a hidden input. */
export function hidden(page: Page, name: string): string | undefined {
  for (const match of page.html.matchAll(/<input\b([^>]*)>/g)) {
    if (attribute(match[1] ?? "", "name") === name && attribute(match[1] ?? "", "type") === "hidden") return attribute(match[1] ?? "", "value");
  }
  return undefined;
}

/** Validation messages shown next to fields and above the form. */
export function errors(page: Page): string[] {
  const out = [...page.html.matchAll(/<p class="error">([\s\S]*?)<\/p>/g)].map((m) => textOf(m[1] ?? ""));
  const summary = /<div class="flash error"[^>]*>([\s\S]*?)<\/div>/.exec(page.html)?.[1] ?? "";
  for (const line of summary.matchAll(/<p>([\s\S]*?)<\/p>/g)) out.push(textOf(line[1] ?? ""));
  return out;
}
