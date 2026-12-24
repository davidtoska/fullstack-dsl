import { execFile, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Builds the generated clients and serves them as files, for the demo and the tests. */

export type ClientLanguage = "elm" | "react";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** The Elm compiler, or undefined when none is installed. */
export function findElm(): string | undefined {
  // Where the npm package `elm` puts the compiler for this machine.
  const local = join(root, "node_modules/@elm_binaries", `${process.platform}_${process.arch}`, process.platform === "win32" ? "elm.exe" : "elm");
  for (const candidate of ["elm", local]) {
    if (candidate !== "elm" && !existsSync(candidate)) continue;
    if (spawnSync(candidate, ["--version"], { encoding: "utf8" }).status === 0) return candidate;
  }
  return undefined;
}

export function buildElmClient(elm: string, dir: string): void {
  const run = spawnSync(elm, ["make", "src/Main.elm", "--optimize", "--output=elm.js"], { cwd: dir, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`Elm does not compile ${dir}:\n${run.stdout ?? ""}${run.stderr ?? ""}${run.error?.message ?? ""}`);
}

/** What `npm run build` does in the client, with the tools of this repository. React is found from the folder of the client, as always. */
export async function buildReactClient(dir: string): Promise<void> {
  await new Promise<void>((done, failed) => {
    execFile(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", dir], { encoding: "utf8" }, (failure, stdout, stderr) => (failure === null ? done() : failed(new Error(`TypeScript does not accept ${dir}:\n${stdout}${stderr}`))));
  });
  const { build } = await import("esbuild");
  await build({ entryPoints: [join(dir, "src/main.tsx")], outfile: join(dir, "app.js"), bundle: true, minify: true, jsx: "automatic", logLevel: "silent" });
}

const TYPES: Readonly<Record<string, string>> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

export interface ServedClient {
  readonly origin: string;
  stop(): Promise<void>;
}

/** Serves the files at the top of a folder. `config.js` is answered here, since only the caller knows where the server is. */
export function serveClient(dir: string, api: () => string, port = 0): Promise<ServedClient> {
  const server = createServer((request, response) => {
    const name = (request.url ?? "/").split("?")[0]?.slice(1) || "index.html";
    const type = TYPES[extname(name)];
    if (name === "config.js") {
      response.writeHead(200, { "content-type": TYPES[".js"] }).end(`window.API_ORIGIN = ${JSON.stringify(api())};\n`);
    } else if (type !== undefined && readdirSync(dir).includes(name)) {
      response.writeHead(200, { "content-type": type }).end(readFileSync(join(dir, name)));
    } else {
      response.writeHead(404).end();
    }
  });
  return new Promise((ready, failed) => {
    server.once("error", failed);
    server.listen(port, "127.0.0.1", () =>
      ready({
        origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        stop: () =>
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      }),
    );
  });
}
