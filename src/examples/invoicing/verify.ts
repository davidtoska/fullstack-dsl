import {
  compileToIR,
  formatDiagnostics,
  runGenerators,
  stableStringify,
  type AppIR,
  type TargetGenerator,
} from "../../index.ts";
import { invoicingApp } from "./app.ts";

/**
 * Minimal neutral generator demonstrating the `TargetGenerator` plugin contract:
 * emits the canonical IR JSON and a Markdown architecture manifest.
 */
const irManifestGenerator: TargetGenerator = {
  id: "ir-manifest",
  layer: "docs",
  description: "Emits canonical JSON IR and an implementation-agnostic summary manifest.",
  generate(ir: AppIR) {
    const { spec } = ir;
    const summary = [
      `# ${typeof spec.app.name === "string" ? spec.app.name : spec.app.name["en"] ?? spec.app.id}`,
      "",
      `- IR Version: \`${ir.irVersion}\``,
      `- Content Hash: \`${ir.contentHash.slice(0, 16)}\``,
      `- Tenancy: \`${spec.security.tenancy.mode}\``,
      `- Entities (${Object.keys(spec.entities).length}): ${Object.keys(spec.entities).join(", ")}`,
      `- DTOs (${Object.keys(spec.dtos).length}): ${Object.keys(spec.dtos).join(", ")}`,
      `- Operations (${Object.keys(spec.operations).length}): ${Object.keys(spec.operations).join(", ")}`,
      `- State Machines (${Object.keys(spec.stateMachines).length}): ${Object.keys(spec.stateMachines).join(", ")}`,
      `- Views (${Object.keys(spec.ui.views).length}): ${Object.keys(spec.ui.views).join(", ")}`,
      "",
    ].join("\n");

    return {
      files: [
        { path: "ir/app.ir.json", content: `${stableStringify(ir, 2)}\n`, mode: "overwrite" },
        { path: "docs/MANIFEST.md", content: summary, mode: "overwrite" },
      ],
    };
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

const bundle = runGenerators(result.ir, [{ generator: irManifestGenerator }]);
console.log(`Compiled "${result.ir.spec.app.id}" successfully.`);
console.log(`IR hash: ${result.ir.contentHash}`);
console.log(`Emitted ${bundle.files.length} virtual file(s):`);
for (const file of bundle.files) {
  console.log(`  - ${file.path} (${file.content.length} bytes, mode=${file.mode})`);
}
