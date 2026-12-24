import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { helpdeskApp } from "../examples/apps/helpdesk/app.ts";
import { findGo, generateGoApp } from "../examples/apps/helpdesk/harness.ts";
import { discard } from "./suites/api-client.ts";

/**
 * What cannot be reached over HTTP: every kind of migration on its own,
 * settings, stopping, panics. The tests are written in Go, in tests/go, and
 * run inside a generated application.
 */

const go = findGo();

test("the Go tests of the runtime pass, and so does go vet", { skip: go === undefined ? "Go is not installed" : false, timeout: 600_000 }, () => {
  assert.ok(go);
  const dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-inside-"));
  try {
    const app = generateGoApp(helpdeskApp, dir).dir;
    cpSync(fileURLToPath(new URL("./go/", import.meta.url)), app, { recursive: true });
    const run = spawnSync(go, ["test", "-vet=all", "."], { cwd: app, encoding: "utf8" });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  } finally {
    discard(dir);
  }
});
