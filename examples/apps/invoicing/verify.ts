import { compileToIR, formatDiagnostics, resolveText, runGenerators, type AppIR, type TargetGenerator } from "../../toolkit/index.ts";
import { irGenerator, openApiGenerator, sqliteGenerator } from "../../generators/index.ts";
import { invoicingApp } from "./app.ts";

/**
 * Compiles the reference specification and runs every built-in generator plus
 * one inline generator, to show how small a `TargetGenerator` plugin can be.
 *
 * Nothing is written to disk here; use `npm run generate:example` for that.
 */
const manifestGenerator: TargetGenerator = {
  id: "manifest",
  layer: "docs",
  description: "Emits an implementation-agnostic summary of the application.",
  generate(ir: AppIR) {
    const { spec, resolved } = ir;
    const list = (names: readonly string[]): string => `(${names.length}): ${names.join(", ")}`;
    const summary = [
      `# ${resolveText(spec.app.name, spec.i18n.defaultLocale)}`,
      "",
      `- IR Version: \`${ir.irVersion}\``,
      `- Content Hash: \`${ir.contentHash.slice(0, 16)}\``,
      `- Tenancy: \`${spec.security.tenancy.mode}\``,
      `- Entities ${list(Object.keys(spec.entities))}`,
      `- DTOs ${list(Object.keys(spec.dtos))}`,
      `- Operations ${list(Object.keys(spec.operations))}`,
      `- Actions ${list(resolved.actions.map((a) => a.id))}`,
      `- State Machines ${list(Object.keys(spec.stateMachines))}`,
      `- Views ${list(Object.keys(spec.ui.views))}`,
      "",
    ].join("\n");
    return { files: [{ path: "docs/MANIFEST.md", content: summary, mode: "overwrite" }] };
  },
};

const result = compileToIR(invoicingApp);
if (!result.ok) {
  console.error("Specification validation failed:\n");
  console.error(formatDiagnostics(result.diagnostics));
  process.exit(1);
}

if (result.warnings.length > 0) {
  console.warn("Warnings:\n" + formatDiagnostics(result.warnings) + "\n");
}

const bundle = runGenerators(result.ir, [
  { generator: irGenerator },
  { generator: sqliteGenerator },
  { generator: openApiGenerator },
  { generator: manifestGenerator },
]);

console.log(`Compiled "${result.ir.spec.app.id}" successfully.`);
console.log(`IR hash: ${result.ir.contentHash}`);
console.log(`Resolved ${result.ir.resolved.actions.length} action(s) from ${Object.keys(result.ir.spec.operations).length} operation(s).`);
console.log(`Emitted ${bundle.files.length} virtual file(s):`);
for (const file of bundle.files) {
  console.log(`  - ${file.path} (${file.content.length} bytes, mode=${file.mode})`);
}
if (bundle.diagnostics.length > 0) {
  console.log(`\nGenerator notes:\n${formatDiagnostics(bundle.diagnostics)}`);
}
if (bundle.diagnostics.some((d) => d.severity === "error")) {
  process.exit(1);
}
