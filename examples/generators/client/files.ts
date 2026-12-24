import { readFileSync } from "node:fs";
import type { GeneratedFile } from "../../../src/index.ts";
import type { ClientPlan } from "./plan.ts";

/** What every client has beside its code, whatever that is written in. */
export function clientFiles(plan: ClientPlan, { body, build, language }: { readonly body: string; readonly build: string; readonly language: string }): GeneratedFile[] {
  const escaped = plan.title.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return [
    {
      path: "index.html",
      content: `<!doctype html>
<html lang="${plan.locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escaped}</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
${body}
</body>
</html>
`,
      mode: "overwrite",
    },
    { path: "style.css", content: readFileSync(new URL("./style.css", import.meta.url), "utf8").replace(/\r\n/g, "\n"), mode: "overwrite" },
    // Where the server is differs from place to place, so the file is written once and then left alone.
    { path: "config.js", content: '// Where the server is. Empty when it answers at the same address as this page.\nwindow.API_ORIGIN = "http://127.0.0.1:8080";\n', mode: "scaffoldOnce" },
    {
      path: "README.md",
      content: `# ${plan.title}

A client in ${language}, generated from the specification. Build it in this folder:

\`\`\`bash
${build}
\`\`\`

Then serve the folder as files, with any web server. \`config.js\` says where the application's server is, and is yours to change. The server must let this address in, and both must be on the same site:

\`\`\`bash
./app -api-origins http://127.0.0.1:9001
\`\`\`
`,
      mode: "overwrite",
    },
  ];
}
