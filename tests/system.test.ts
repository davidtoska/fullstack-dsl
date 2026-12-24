import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crmSystem } from "../examples/apps/crm/system.ts";
import { desk } from "../examples/apps/support/clients/desk.ts";
import { portal } from "../examples/apps/support/clients/portal.ts";
import { supportServer } from "../examples/apps/support/server.ts";
import { supportSystem } from "../examples/apps/support/system.ts";
import { goGenerator } from "../examples/generators/go/index.ts";
import { sqliteGenerator } from "../examples/generators/sql/index.ts";
import { compileSystem, defineCompactSystem, defineFeatureSystem, features, formatDiagnostics, runGenerators, stableStringify, type CompactClient, type Diagnostic, type SystemSpec } from "../examples/toolkit/index.ts";
import { base } from "./helpers.ts";

const compiled = (system: SystemSpec) => {
  const result = compileSystem(system);
  assert.ok(result.ok, result.ok ? "" : formatDiagnostics(result.diagnostics));
  return result;
};
const problems = (system: SystemSpec): readonly Diagnostic[] => {
  const result = compileSystem(system);
  return result.ok ? result.warnings : result.diagnostics;
};
const { ui, dslVersion: _version, ...parts } = base;
const server = { dslVersion: "0.1.0" as const, ...parts };
const web = { label: "Web", platform: "web" as const, roles: ["member"] as const };

describe("One server, several clients", () => {
  for (const [name, system] of Object.entries({ support: supportSystem, crm: crmSystem })) {
    it(`${name}: compiles cleanly, and every client has the same server`, () => {
      const result = compiled(system);
      assert.deepEqual(result.warnings, []);
      const servers = Object.values(result.clients).map(({ ir }) => {
        const { ui: _ui, ...rest } = ir.spec;
        return stableStringify(rest);
      });
      assert.equal(servers.length, Object.keys(system.clients).length);
      assert.ok(servers.length > 1);
      assert.equal(new Set(servers).size, 1);
    });

    it(`${name}: the database is the same whichever client it is generated from, and Go takes each`, () => {
      const schemas = Object.values(compiled(system).clients).map(({ ir }) => {
        const go = runGenerators(ir, [{ generator: goGenerator }]);
        assert.deepEqual(go.diagnostics.filter((d) => d.severity === "error"), []);
        return JSON.stringify(runGenerators(ir, [{ generator: sqliteGenerator }]).files);
      });
      assert.equal(new Set(schemas).size, 1);
    });
  }

  it("each client has its own screens for the same entity", () => {
    const { clients } = supportSystem;
    const columns = (client: string) => {
      const list = clients[client]?.views["ticketList"];
      return list?.kind === "listView" ? list.columns.map((c) => c.field) : undefined;
    };
    assert.deepEqual(columns("desk"), ["subject", "status", "priority", "teamId", "updatedAt"]);
    assert.deepEqual(columns("portal"), ["subject", "status"]);
    assert.equal(clients["portal"]?.routes["tickets"]?.path, "/my-tickets");
    assert.equal(clients["portal"]?.views["teamList"], undefined);
  });

  it("a feature has no form in a client whose roles cannot save it", () => {
    assert.ok(crmSystem.clients["office"]?.views["taskForm"]);
    assert.equal(crmSystem.clients["field"]?.views["taskForm"], undefined);
  });
});

describe("Problems in a system", () => {
  it("level 1: a client's are reported in that client, the server's once and in the server", () => {
    const broken = { ...web, ...ui, defaultRoute: "nowhere" };
    const found = problems({ server, clients: { good: { ...web, ...ui }, bad: broken } });
    assert.deepEqual(found.map((d) => [d.code, d.path, d.expandedPath]), [["UNKNOWN_ROUTE", "clients.bad.defaultRoute", undefined]]);

    const badServer = { ...server, operations: { tasks: { ...server.operations.tasks, listDto: "Nope" } } };
    const inServer = problems({ server: badServer, clients: { a: { ...web, ...ui }, b: { ...web, ...ui } } }).filter((d) => d.path === "server.operations.tasks.listDto");
    assert.equal(inServer.length, 1);
  });

  it("level 2: are reported where they were written, on the side they were written", () => {
    const typo: CompactClient = { ...portal, screens: { Ticket: { ...portal.screens["Ticket"], list: ["subject", "sattus"] } } };
    const column = problems(defineCompactSystem({ server: supportServer, clients: { desk, portal: typo } })).find((d) => d.code === "UNKNOWN_VIEW_FIELD");
    assert.equal(column?.path, "clients.portal.screens.Ticket.list[1]");
    assert.equal(column.expandedPath, "clients.portal.views.ticketList.columns[1].field");

    const agent = { ...supportServer.roles.agent, can: { Ticket: { raed: true as const } } };
    const verb = problems(defineCompactSystem({ server: { ...supportServer, roles: { ...supportServer.roles, agent } }, clients: { desk, portal } })).filter((d) => d.code === "COMPACT_UNKNOWN_VERB");
    assert.deepEqual(verb.map((d) => d.path), ["server.roles.agent.can.Ticket.raed"]);

    const unknown: CompactClient = { ...portal, screens: { ...portal.screens, Invoice: { list: ["id"] } } };
    assert.ok(problems(defineCompactSystem({ server: supportServer, clients: { unknown } })).some((d) => d.path === "clients.unknown.screens.Invoice"));
  });

  it("level 3: are reported in the feature or the client", () => {
    const found = problems(
      defineFeatureSystem({
        server: { id: "x", name: "X", tenants: "one", features: [features.tasks({ about: "Kontact" })] },
        clients: { web: { label: "Web", platform: "web", roles: ["member"], features: ["tasks", "taks"] } },
      }),
    );
    assert.ok(found.some((d) => d.path.startsWith("server.features.tasks.entities.Task.fields.aboutId")), formatDiagnostics(found));
    assert.ok(found.some((d) => d.code === "FEATURE_NOT_ON_SERVER" && d.path === "clients.web.features[1]"));
  });

  it("a system needs clients, and clients need roles that exist and can open their pages", () => {
    assert.deepEqual(problems({ server, clients: {} }).map((d) => d.code), ["SYSTEM_WITHOUT_CLIENTS"]);
    assert.ok(problems({ server, clients: { a: { ...web, ...ui, roles: ["membre"] } } }).some((d) => d.code === "CLIENT_UNKNOWN_ROLE" && d.path === "clients.a.roles[0]"));

    const forCustomers: CompactClient = { ...desk, roles: ["customer"] };
    const closed = problems(defineCompactSystem({ server: supportServer, clients: { forCustomers } })).filter((d) => d.code === "CLIENT_ROUTE_FOR_NOBODY");
    assert.ok(closed.length > 0);
    assert.ok(closed.every((d) => d.path.startsWith("clients.forCustomers.screens.Team")), formatDiagnostics(closed));
  });

  it("something in the server that one client leaves unused is not called unused", () => {
    // The portal shows no teams; the desk does.
    assert.deepEqual(problems(supportSystem), []);
  });
});
