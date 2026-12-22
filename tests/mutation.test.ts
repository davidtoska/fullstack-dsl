import assert from "node:assert/strict";
import test from "node:test";
import { validateApp, type AppSpec } from "../src/index.ts";
import { helpdeskApp } from "../src/examples/helpdesk/app.ts";
import { invoicingApp } from "../src/examples/invoicing/app.ts";

/**
 * Every name a specification writes is either checked, or known not to be.
 *
 * Each string of two valid specifications that could be a name is changed, one
 * at a time, into a name that cannot exist, and the specification is validated
 * again. A change that brings no new diagnostic is a place where a misspelling
 * passes unnoticed. Such places are allowed only when they are listed below
 * with the reason, so a reference added to the format without a check fails
 * here rather than in a generated application.
 */

/** Text for people: whatever it says is right. */
const PROSE = new Set([
  "label", "pluralLabel", "description", "title", "message", "hint", "placeholder", "help", "helpText", "confirm", "guardMessage", "newLabel",
  "name", "tagline", "emptyTitle", "emptyDescription", "summary", "text", "subject", "body", "tooltip", "prefix", "suffix", "validationMessage",
  "onSuccessToast",
]);

/** Keys whose value TypeScript limits to a fixed set: a wrong one does not compile. */
const CLOSED = new Set([
  "kind", "dslVersion", "version", "severity", "op", "scope", "tone", "mode", "presentation", "direction", "conflictStrategy", "method", "onDelete",
  "format", "sameSite", "align", "variant", "layout", "size", "density", "strategy", "richFormat", "widget", "icon", "color", "category", "privacy",
  "backoff", "unit", "resetPeriod", "traits", "httpCategory", "cardinality", "delivery", "style", "keyBy", "scopes", "pinned", "operator",
  "redactPrivacyLevels", "counts", "per", "span",
]);

/** Collections whose keys are names chosen by the author, so that paths can be compared across specifications. */
const NAMED = new Set([
  "entities", "fields", "relations", "enums", "structs", "dtos", "operations", "stateMachines", "hooks", "errors", "permissions", "roles", "grants",
  "views", "routes", "events", "jobs", "params", "values", "schedules", "limits", "externalPorts", "input", "output", "payload", "emailTemplates",
  "variables",
]);

/**
 * Places where a changed name passes unnoticed, and why that is right.
 * Anything else that passes is a hole.
 */
const UNCHECKED: Readonly<Record<string, string>> = {
  // --- names given here, not referred to
  "app.id": "names the application",
  "stateMachines.*.transitions[].action": "names the transition",
  "entities.*.invariants[].code": "names the rule for the client",
  "security.tenancy.plans[].key": "names the plan",
  "security.tenancy.plans[].features[]": "names a feature; gates that use an unknown one are reported",
  "enums.*.values[].value": "names the value; uses of an unknown one are reported",
  "operations.*.cacheTags[]": "names a tag; invalidating an unknown one is reported",
  "async.jobs.*.steps[].outputAs": "names a binding; reading an unknown one is reported",
  "ui.views.*.sections[].id": "names the section",
  "ui.views.*.widgets[].id": "names the widget",
  "ui.views.*.primaryAction.id": "names the action",
  "ui.views.*.rowActions[].id": "names the action",
  "ui.views.*.headerActions[].id": "names the action",
  // --- addresses and settings of the world outside the specification
  "operations.*.basePath": "an address",
  "operations.*.transport.http.path": "an address",
  "ui.routes.*.path": "an address",
  "operations.*.provider": "the name of an outside service",
  "operations.*.verification.header": "an HTTP header",
  "operations.*.verification.secretEnv": "an environment variable",
  "security.authSchemes[].cookieName": "a cookie",
  "security.authSchemes[].headerName": "an HTTP header",
  "hooks.*.portName": "a hint for the target, by its own definition",
  "async.schedules.*.cron": "checked for its shape, not its words",
  // --- values with no rule to break
  "entities.*.fields.*.type.pattern": "another valid pattern",
  "hooks.*.output.*.type.acceptMimeTypes[]": "another well-formed media type",
  "operations.*.acceptMimeTypes[]": "another well-formed media type",
  "security.roles.*.grants.*": "a scope: limited by TypeScript",
  "security.rowPolicies[].operations[]": "limited by TypeScript",
};

type Path = readonly (string | number)[];
interface Site {
  readonly path: Path;
  readonly parent: Record<string | number, unknown>;
  readonly key: string | number;
  readonly original: string;
}

function pattern(path: Path): string {
  const out: string[] = [];
  for (const [index, segment] of path.entries()) {
    const before = path[index - 1];
    if (typeof segment === "number") out.push("[]");
    else if (typeof before === "string" && NAMED.has(before)) out.push("*");
    else out.push(segment);
  }
  return out.join(".").replaceAll(".[]", "[]");
}

/** The nearest named key: an item of a list answers to the key that holds the list. */
const holder = (path: Path): string => [...path].reverse().find((segment): segment is string => typeof segment === "string") ?? "";

function collect(node: unknown, path: Path, prose: boolean, sites: Site[]): void {
  if (node === null || typeof node !== "object") return;
  const record = node as Record<string | number, unknown>;
  const isLiteral = !Array.isArray(node) && record["kind"] === "literal";
  for (const key of Array.isArray(node) ? node.keys() : Object.keys(record)) {
    const value = record[key];
    const here = [...path, key];
    const text = prose || (typeof key === "string" && PROSE.has(key));
    if (typeof value !== "string") {
      collect(value, here, text, sites);
    } else if (!text && !CLOSED.has(holder(here)) && !(isLiteral && key === "value") && !(key === "key" && record["kind"] === "context")) {
      sites.push({ path: here, parent: record, key, original: value });
    }
  }
}

const fingerprint = (d: { severity: string; code: string; path: string; message: string }): string => `${d.severity}|${d.code}|${d.path}|${d.message}`;

/** The kinds of place where a changed name brought no new diagnostic. */
function unnoticed(source: AppSpec): Map<string, string> {
  const spec = structuredClone(source) as unknown as Record<string, unknown>;
  const validate = (): string[] => validateApp(spec as unknown as AppSpec).diagnostics.map(fingerprint);
  const baseline = new Set(validate());
  const sites: Site[] = [];
  collect(spec, [], false, sites);

  const missed = new Map<string, string>();
  for (const site of sites) {
    site.parent[site.key] = `${site.original}Zz`;
    if (validate().every((found) => baseline.has(found))) missed.set(pattern(site.path), `${site.path.join(".")} = "${site.original}"`);
    site.parent[site.key] = site.original;
  }
  return missed;
}

const examples = [["helpdesk", helpdeskApp], ["invoicing", invoicingApp]] as const;
const needed = new Set<string>();

for (const [name, spec] of examples) {
  test(`no misspelled name passes unnoticed in the ${name} example`, { timeout: 300_000 }, () => {
    const missed = unnoticed(spec);
    for (const place of missed.keys()) needed.add(place);
    const holes = [...missed].filter(([place]) => UNCHECKED[place] === undefined).map(([place, example]) => `${place}   (${example})`);
    assert.deepEqual(holes, [], "a name that is neither checked nor listed as free");
  });
}

test("the list of unchecked places holds nothing that has since been checked", () => {
  assert.deepEqual(Object.keys(UNCHECKED).filter((place) => !needed.has(place)), []);
});
