import { defineCompactApp, defineEnum, e, f } from "../../toolkit/index.ts";

/**
 * The helpdesk of `app.ts`, written in the compact form.
 *
 * It is the same application: the same tables, the same permissions held by
 * the same roles, the same rules about rows, the same pages. `app.ts` spells
 * out the DTOs, the resource operations, the permissions, the row policies,
 * the routes and the views; here they follow from what is said about each
 * entity. `tests/compact.test.ts` holds the two against each other, and the
 * end-to-end tests of the generated Go application run against both.
 */

const L = (en: string, nb: string) => ({ en, nb });

const TicketPriority = defineEnum([
  { value: "low", label: L("Low", "Lav"), tone: "neutral" },
  { value: "normal", label: L("Normal", "Normal"), tone: "info" },
  { value: "high", label: L("High", "Høy"), tone: "warning" },
  { value: "urgent", label: L("Urgent", "Haster"), tone: "danger" },
]);

export const helpdeskCompact = defineCompactApp({
  app: {
    id: "helpdesk",
    name: L("Helpdesk", "Kundeservice"),
    version: "0.1.0",
    description: L("A support desk for small teams.", "Kundeservice for små team."),
  },
  i18n: { defaultLocale: "en", supportedLocales: ["en", "nb"] },
  tenancy: {
    mode: "sharedSchema",
    allowSelfServiceSignup: true,
    limits: { maxUsers: { counts: "users" }, maxTickets: { counts: "rows", entity: "Ticket", per: "month", label: L("tickets", "saker") } },
    plans: [
      { key: "free", label: L("Free", "Gratis"), features: [], limits: { maxUsers: 5, maxTickets: 100 } },
      { key: "team", label: L("Team", "Team"), features: ["teams"], limits: { maxUsers: 25 } },
    ],
  },
  auth: [{ kind: "sessionCookie", cookieName: "helpdesk_session", ttlMinutes: 720, sameSite: "lax" }],
  security: { passwordPolicy: { minLength: 10 }, audit: { enabled: true, immutableLog: true } },
  enums: { TicketPriority },
  home: "Ticket",
  menu: ["Ticket", "Customer", "Team"],

  entities: {
    Team: {
      label: L("Team", "Team"),
      pluralLabel: L("Teams", "Team"),
      traits: ["timestamps"],
      displayField: "name",
      fields: {
        name: f.string({ label: L("Name", "Navn"), maxLength: 60, required: true, unique: true, sortable: true, searchable: true }),
        description: f.string({ label: L("Description", "Beskrivelse"), maxLength: 200 }),
      },
      access: { read: true, write: true, delete: true },
      list: ["name", "description"],
      sort: { field: "name", direction: "asc" },
      form: ["name", { field: "description", span: "half" }],
      newLabel: L("New team", "Nytt team"),
    },

    Customer: {
      label: L("Customer", "Kunde"),
      pluralLabel: L("Customers", "Kunder"),
      traits: ["owned", "timestamps", "archivable"],
      displayField: "name",
      fields: {
        name: f.string({ label: L("Name", "Navn"), maxLength: 120, required: true, sortable: true, searchable: true }),
        email: f.email({ label: L("Email", "E-post"), required: true, unique: true, searchable: true }),
        phone: f.string({ label: L("Phone", "Telefon"), maxLength: 32 }),
        company: f.string({ label: L("Company", "Firma"), maxLength: 120, sortable: true, searchable: true }),
        notes: f.text({ label: L("Notes", "Notater"), maxLength: 2000 }),
        monthlyFee: f.money({ label: L("Monthly fee", "Månedspris"), defaultCurrency: "NOK", allowedCurrencies: ["NOK", "EUR"], minMinor: 0 }),
        // Stamped from the signed-in user when the record is created.
        teamId: f.ref("Team", { label: L("Team", "Team"), readOnly: true, filterable: true }),
      },
      relations: {
        tickets: { kind: "hasMany", target: "Ticket", foreignKey: "customerId", label: L("Tickets", "Saker") },
      },
      access: { read: ["own", "team", "all"], write: ["own", "team", "all"] },
      scope: { team: "teamId" },
      list: ["name", "company", "email", "phone", "monthlyFee", "teamId"],
      sort: { field: "name", direction: "asc" },
      subtitle: "company",
      detail: [{ section: L("Contact", "Kontakt") }, "email", "phone", "monthlyFee", "teamId", "notes"],
      related: [{ relation: "tickets", columns: ["subject", "status", "priority", "updatedAt"] }],
      form: ["name", "company", "email", "phone", "monthlyFee", "notes"],
      newLabel: L("New customer", "Ny kunde"),
    },

    Ticket: {
      label: L("Ticket", "Sak"),
      pluralLabel: L("Tickets", "Saker"),
      traits: ["owned", "versioned", "timestamps", "auditable"],
      displayField: "subject",
      fields: {
        subject: f.string({ label: L("Subject", "Emne"), maxLength: 140, minLength: 3, required: true, searchable: true, sortable: true }),
        description: f.text({ label: L("Description", "Beskrivelse"), maxLength: 5000 }),
        priority: f.enum("TicketPriority", { label: L("Priority", "Prioritet"), required: true, default: "normal", filterable: true, sortable: true }),
        customerId: f.ref("Customer", { label: L("Customer", "Kunde"), required: true, filterable: true }),
        teamId: f.ref("Team", { label: L("Team", "Team"), readOnly: true, filterable: true }),
        dueDate: f.date({ label: L("Due date", "Frist"), sortable: true }),
        confidential: f.bool({
          label: L("Confidential", "Konfidensiell"),
          hint: L("Only you and workspace administrators can see a confidential ticket.", "Bare du og administratorer kan se en konfidensiell sak."),
          default: false,
        }),
        resolution: f.text({ label: L("Resolution", "Løsning"), maxLength: 2000, readOnly: true }),
        resolvedAt: f.datetime({ label: L("Resolved", "Løst"), readOnly: true }),
      },
      relations: {
        customer: { kind: "belongsTo", target: "Customer", foreignKey: "customerId" },
      },
      invariants: [
        {
          code: "RESOLVED_NEEDS_RESOLUTION",
          rule: e.or(e.inList(e.field<string>("status"), e.list(["open", "pending"])), e.isNotNull(e.field("resolution"))),
          message: L("A resolved ticket must say how it was resolved.", "En løst sak må beskrive løsningen."),
          targetField: "resolution",
        },
      ],

      lifecycle: {
        initial: "open",
        states: {
          open: { label: L("Open", "Åpen"), tone: "info" },
          pending: { label: L("Waiting on customer", "Venter på kunde"), tone: "warning" },
          resolved: { label: L("Resolved", "Løst"), tone: "success", lockFields: ["customerId", "priority"] },
          closed: { label: L("Closed", "Lukket"), tone: "neutral", terminal: true, readOnlyRecord: true },
        },
        transitions: {
          awaitCustomer: { label: L("Wait for customer", "Vent på kunde"), from: "open", to: "pending" },
          resume: { label: L("Customer replied", "Kunden har svart"), from: "pending", to: "open" },
          resolve: {
            label: L("Resolve", "Løs"),
            from: ["open", "pending"],
            to: "resolved",
            tone: "success",
            input: { resolution: f.text({ label: L("How was it resolved?", "Hvordan ble saken løst?"), maxLength: 2000, minLength: 5, required: true }) },
            effects: [{ kind: "setFields", target: "self", values: { resolution: e.input("resolution"), resolvedAt: e.ctx.now } }],
          },
          reopen: {
            label: L("Reopen", "Gjenåpne"),
            from: "resolved",
            to: "open",
            requireReason: true,
            effects: [{ kind: "setFields", target: "self", values: { resolution: e.lit(null), resolvedAt: e.lit(null) } }],
          },
          close: {
            label: L("Close", "Lukk"),
            from: "resolved",
            to: "closed",
            permission: "close",
            tone: "danger",
            confirm: L("A closed ticket can no longer be changed.", "En lukket sak kan ikke endres."),
          },
        },
      },

      access: {
        read: ["own", "team", "all"],
        write: ["own", "team", "all"],
        close: { scopes: ["team", "all"], sensitive: true },
      },
      scope: { team: "teamId" },
      rules: [
        {
          // A confidential ticket is for its owner and workspace administrators only.
          on: ["read", "update", "transition"],
          rule: e.or(e.not(e.field<boolean>("confidential")), e.eq(e.field("ownerId"), e.ctx.actorId), e.ctx.isTenantAdmin),
        },
      ],

      list: ["subject", "status", "priority", "customerId", "teamId", "dueDate", "updatedAt"],
      filters: ["status", "priority", "customerId"],
      sort: { field: "updatedAt", direction: "desc" },
      empty: {
        title: L("No tickets", "Ingen saker"),
        description: L("Tickets you may see will show up here.", "Saker du har tilgang til, vises her."),
      },
      summary: ["priority", "dueDate"],
      detail: [
        "customerId",
        "teamId",
        "description",
        { field: "confidential", visibleWhen: e.field<boolean>("confidential") },
        { field: "resolution", visibleWhen: e.isNotNull(e.field("resolution")) },
        { field: "resolvedAt", visibleWhen: e.isNotNull(e.field("resolvedAt")) },
        "createdAt",
      ],
      form: ["subject", "customerId", "priority", "dueDate", "confidential", "description"],
      newLabel: L("New ticket", "Ny sak"),
    },
  },

  roles: {
    admin: { label: L("Administrator", "Administrator"), admin: true },
    lead: {
      label: L("Team lead", "Teamleder"),
      can: {
        Team: { read: true },
        Customer: { read: "all", write: "team" },
        Ticket: { read: "team", write: "team", close: "team" },
      },
    },
    agent: {
      label: L("Agent", "Saksbehandler"),
      can: {
        Team: { read: true },
        Customer: { read: "team", write: "own" },
        Ticket: { read: "own", write: "own" },
      },
    },
    viewer: {
      label: L("Viewer", "Lesetilgang"),
      can: { Team: { read: true }, Customer: { read: "all" }, Ticket: { read: "all" } },
    },
  },
});

export default helpdeskCompact;
