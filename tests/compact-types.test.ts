import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineCompactApp, defineEnum, e, f } from "../examples/toolkit/index.ts";

/**
 * What the editor catches in a compact specification.
 *
 * Each case below is a mistake, and above each mistake stands
 * `@ts-expect-error`: the type checker must object to that very line, or
 * `npm run typecheck` fails on the directive itself. The cases are never run.
 */

const base = {
  app: { id: "crm", name: "CRM", version: "1.0.0" },
  tenancy: "sharedSchema",
} as const;

const Team = {
  label: "Team",
  displayField: "name",
  fields: { name: f.string({ required: true, maxLength: 60 }) },
  access: { read: true, write: true },
  list: ["name"],
  form: ["name"],
} as const;

const admin = { label: "Administrator", admin: true } as const;

function mistakesTheEditorCatches(): void {
  // -- Screens name fields of the entity -------------------------------------

  defineCompactApp({
    ...base,
    entities: {
      Customer: {
        label: "Customer",
        traits: ["owned", "timestamps"],
        fields: { name: f.string({ required: true }), email: f.email({ required: true }) },
        access: { read: true, write: true },
        // @ts-expect-error "emial" is not a field of Customer
        list: ["name", "emial"],
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    entities: {
      Customer: {
        label: "Customer",
        fields: { name: f.string({ required: true }), email: f.email({ required: true }) },
        access: { read: true, write: true },
        list: ["name"],
        // @ts-expect-error a column given in the long form is checked the same way
        detail: ["email", { field: "phone" }],
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    entities: {
      Customer: {
        label: "Customer",
        // No "timestamps" trait, so there is no updatedAt to show.
        traits: ["owned"],
        fields: { name: f.string({ required: true }) },
        access: { read: true, write: true },
        // @ts-expect-error updatedAt comes with the "timestamps" trait, which Customer does not have
        list: ["name", "ownerId", "updatedAt"],
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    entities: {
      Customer: {
        label: "Customer",
        traits: ["timestamps"],
        fields: { name: f.string({ required: true }) },
        access: { read: true, write: true },
        list: ["name", "createdAt"],
        // @ts-expect-error a form takes declared fields only: createdAt is set by the server
        form: ["name", "createdAt"],
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    entities: {
      Customer: {
        label: "Customer",
        fields: { name: f.string({ required: true }) },
        access: { read: true },
        list: ["name"],
        // @ts-expect-error "nmae" is not a field of Customer
        sort: { field: "nmae", direction: "asc" },
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    entities: {
      Customer: {
        label: "Customer",
        fields: { name: f.string({ required: true }) },
        access: { read: ["own", "team", "all"] },
        // @ts-expect-error the team scope must be decided by a field of Customer
        scope: { team: "teamId" },
      },
    },
    roles: { admin },
  });

  // -- References name things that exist --------------------------------------

  defineCompactApp({
    ...base,
    entities: {
      Team,
      Customer: {
        label: "Customer",
        fields: {
          name: f.string({ required: true }),
          // @ts-expect-error there is no entity "Squad"
          teamId: f.ref("Squad", {}),
        },
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    enums: { Tier: defineEnum([{ value: "gold", label: "Gold" }]) },
    entities: {
      Customer: {
        label: "Customer",
        fields: {
          name: f.string({ required: true }),
          tier: f.enum("Tier", {}),
          // @ts-expect-error there is no enum "Teir"
          other: f.enum("Teir", {}),
        },
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    entities: {
      Team,
      Customer: {
        label: "Customer",
        fields: { name: f.string({ required: true }), teamId: f.ref("Team", {}) },
        relations: {
          // @ts-expect-error a belongsTo relation keeps its key on Customer, which has no "squadId"
          team: { kind: "belongsTo", target: "Team", foreignKey: "squadId" },
        },
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    entities: {
      Customer: {
        label: "Customer",
        fields: { name: f.string({ required: true }) },
        relations: {
          // @ts-expect-error there is no entity "Order"
          orders: { kind: "hasMany", target: "Order", foreignKey: "customerId" },
        },
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    entities: {
      Customer: {
        label: "Customer",
        fields: { name: f.string({ required: true }) },
        relations: { tickets: { kind: "hasMany", target: "Ticket", foreignKey: "customerId" } },
        access: { read: true },
        list: ["name"],
        // @ts-expect-error "subjcet" is not a field of Ticket, which the relation leads to
        related: [{ relation: "tickets", columns: ["subjcet"] }],
      },
      Ticket: {
        label: "Ticket",
        fields: { subject: f.string({ required: true }), customerId: f.ref("Customer", { required: true }) },
        access: { read: true },
      },
    },
    roles: { admin },
  });

  // -- A lifecycle names its own states and the entity's verbs ----------------

  defineCompactApp({
    ...base,
    entities: {
      Ticket: {
        label: "Ticket",
        fields: { subject: f.string({ required: true }) },
        lifecycle: {
          initial: "open",
          states: { open: { label: "Open" }, closed: { label: "Closed", terminal: true } },
          transitions: {
            // @ts-expect-error "opne" is not a state
            close: { label: "Close", from: "opne", to: "closed" },
          },
        },
        access: { read: true, write: true },
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    entities: {
      Ticket: {
        label: "Ticket",
        fields: { subject: f.string({ required: true }) },
        lifecycle: {
          // @ts-expect-error "new" is not a state
          initial: "new",
          states: { open: { label: "Open" }, closed: { label: "Closed", terminal: true } },
          transitions: { close: { label: "Close", from: "open", to: "closed" } },
        },
        access: { read: true, write: true },
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    entities: {
      Ticket: {
        label: "Ticket",
        fields: { subject: f.string({ required: true }) },
        lifecycle: {
          initial: "open",
          states: { open: { label: "Open" }, closed: { label: "Closed", terminal: true } },
          transitions: {
            // @ts-expect-error "approve" is not a verb in the access of Ticket
            close: { label: "Close", from: "open", to: "closed", permission: "approve" },
          },
        },
        access: { read: true, write: true },
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    entities: {
      Ticket: {
        label: "Ticket",
        fields: { subject: f.string({ required: true }) },
        lifecycle: {
          initial: "open",
          states: {
            open: { label: "Open" },
            // @ts-expect-error a state can lock fields of Ticket only
            closed: { label: "Closed", terminal: true, lockFields: ["priority"] },
          },
          transitions: { close: { label: "Close", from: "open", to: "closed" } },
        },
        access: { read: true, write: true },
      },
    },
    roles: { admin },
  });

  // -- Roles are granted what exists, with a reach the verb allows ------------

  defineCompactApp({
    ...base,
    entities: { Team },
    roles: {
      admin,
      // @ts-expect-error there is no entity "Teem"
      member: { label: "Member", can: { Teem: { read: true } } },
    },
  });

  defineCompactApp({
    ...base,
    entities: { Team },
    roles: {
      admin,
      // @ts-expect-error Team has no verb "delete" in its access
      member: { label: "Member", can: { Team: { read: true, delete: true } } },
    },
  });

  defineCompactApp({
    ...base,
    entities: {
      Customer: {
        label: "Customer",
        traits: ["owned"],
        fields: { name: f.string({ required: true }) },
        access: { read: ["own", "all"], write: ["own", "all"] },
      },
    },
    roles: {
      admin,
      // @ts-expect-error "team" is not a reach the read verb of Customer is declared with
      sales: { label: "Sales", can: { Customer: { read: "team" } } },
    },
  });

  defineCompactApp({
    ...base,
    entities: { Team },
    roles: {
      admin,
      // @ts-expect-error a verb declared without scopes is granted with `true`, not with a reach
      member: { label: "Member", can: { Team: { read: "all" } } },
    },
  });

  // -- The application names its own entities, and has no keys of its own ------

  defineCompactApp({
    ...base,
    entities: { Team },
    roles: { admin },
    // @ts-expect-error there is no entity "Teams"
    home: "Teams",
  });

  defineCompactApp({
    ...base,
    entities: { Team },
    roles: { admin },
    // @ts-expect-error there is no entity "Customer"
    menu: ["Team", "Customer"],
  });

  defineCompactApp({
    ...base,
    entities: {
      Team: {
        ...Team,
        // @ts-expect-error "columns" is not part of a compact entity (it is called "list")
        columns: ["name"],
      },
    },
    roles: { admin },
  });

  // -- A verb guarded by another verb's permission ----------------------------

  defineCompactApp({
    ...base,
    entities: {
      Team,
      Note: {
        label: "Note",
        fields: { text: f.text({ required: true }) },
        // @ts-expect-error Team has no verb "manage" to point at
        access: { read: "Team.read", write: "Team.manage" },
      },
    },
    roles: { admin },
  });

  defineCompactApp({
    ...base,
    entities: {
      Team,
      Note: {
        label: "Note",
        fields: { text: f.text({ required: true }) },
        access: { read: "Team.read", write: "Team.write" },
      },
    },
    roles: {
      admin,
      // @ts-expect-error Note.write has no permission of its own; it is granted on Team
      sales: { label: "Sales", can: { Team: { read: true }, Note: { write: true } } },
    },
  });

  defineCompactApp({
    ...base,
    entities: { Team },
    roles: { admin },
    // @ts-expect-error "permissions" is not part of a compact application (they are derived from access)
    permissions: {},
  });

  // @ts-expect-error tenancy has no default and must be written
  defineCompactApp({
    app: base.app,
    entities: { Team },
    roles: { admin },
  });

  void e;
}

describe("the compact form in the editor", () => {
  it("has its mistakes caught by the type checker, which is what `npm run typecheck` verifies", () => {
    // Nothing to run: the function is a list of lines the type checker must reject.
    assert.equal(typeof mistakesTheEditorCatches, "function");
  });
});
