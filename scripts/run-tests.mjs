// Runs the tests that build and start generated Go applications (`go`), or all
// the others (`fast`). Which is which is read from the files, so that a new
// test always belongs to one of them. The rest of the arguments go to node:
//
//   node scripts/run-tests.mjs go --test-shard=1/3
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const [group, ...options] = process.argv.slice(2);
if (group !== "fast" && group !== "go") {
  console.error("Usage: node scripts/run-tests.mjs fast|go [options of node --test]");
  process.exit(2);
}

// Everything that needs the toolchain asks findGo, itself or through a suite.
const needsGo = (file) => /\bfindGo\b|from "\.\/suites\//.test(readFileSync(`${root}${file}`, "utf8"));
const files = readdirSync(`${root}tests`)
  .filter((name) => name.endsWith(".test.ts"))
  .map((name) => `tests/${name}`)
  .filter((file) => needsGo(file) === (group === "go"))
  .sort();

const run = spawnSync(process.execPath, ["--test", ...options, ...files], { cwd: root, stdio: "inherit" });
process.exit(run.status ?? 1);
