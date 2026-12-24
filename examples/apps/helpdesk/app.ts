import { defineApp, defineEntity, defineEnum, defineStateMachine, dto, e, f, op, view } from "../../toolkit/index.ts";

/**
 * A small multi-tenant SaaS: a support desk.
 *
 * Every workspace (tenant) has teams, customers, and tickets. Four roles see
 * different slices of the same data. The spec is deliberately small enough to
 * read in one sitting, and complete enough that a target generator can turn
 * it into a running application without any handwritten code.
 */

const L = (en: string, nb: string) => ({ en, nb });

const TicketStatus = defineEnum([
  { value: "open", label: L("Open", "Åpen"), tone: "info" },
  { value: "pending", label: L("Waiting on customer", "Venter på kunde"), tone: "warning" },
  { value: "resolved", label: L("Resolved", "Løst"), tone: "success" },
  { value: "closed", label: L("Closed", "Lukket"), tone: "neutral" },
]);

const TicketPriority = defineEnum([
  { value: "low", label: L("Low", "Lav"), tone: "neutral" },
  { value: "normal", label: L("Normal", "Normal"), tone: "info" },
  { value: "high", label: L("High", "Høy"), tone: "warning" },
  { value: "urgent", label: L("Urgent", "Haster"), tone: "danger" },
]);

const Team = defineEntity({
  label: L("Team", "Team"),
  pluralLabel: L("Teams", "Team"),
  traits: ["tenantScoped", "timestamps"],
  displayField: "name",
  fields: {
    name: f.string({ label: L("Name", "Navn"), maxLength: 60, required: true, unique: true, sortable: true, searchable: true }),
    description: f.string({ label: L("Description", "Beskrivelse"), maxLength: 200 }),
  },
});

const Customer = defineEntity({
  label: L("Customer", "Kunde"),
  pluralLabel: L("Customers", "Kunder"),
  traits: ["tenantScoped", "owned", "timestamps", "archivable"],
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
});

const Ticket = defineEntity({
  label: L("Ticket", "Sak"),
  pluralLabel: L("Tickets", "Saker"),
  traits: ["tenantScoped", "owned", "versioned", "timestamps", "auditable"],
  stateMachine: "TicketFlow",
  stateField: "status",
  displayField: "subject",
  fields: {
    subject: f.string({ label: L("Subject", "Emne"), maxLength: 140, minLength: 3, required: true, searchable: true, sortable: true }),
    description: f.text({ label: L("Description", "Beskrivelse"), maxLength: 5000 }),
    status: f.enum("TicketStatus", { label: L("Status", "Status"), required: true, default: "open", readOnly: true, filterable: true, sortable: true }),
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
      rule: e.or(
        e.inList(e.field<string>("status"), e.list(["open", "pending"])),
        e.isNotNull(e.field("resolution")),
      ),
      message: L("A resolved ticket must say how it was resolved.", "En løst sak må beskrive løsningen."),
      targetField: "resolution",
    },
  ],
});

const TicketFlow = defineStateMachine({
  entity: "Ticket",
  initial: "open",
  states: [
    { name: "open", label: L("Open", "Åpen"), tone: "info" },
    { name: "pending", label: L("Waiting on customer", "Venter på kunde"), tone: "warning" },
    { name: "resolved", label: L("Resolved", "Løst"), tone: "success", lockFields: ["customerId", "priority"] },
    { name: "closed", label: L("Closed", "Lukket"), tone: "neutral", terminal: true, readOnlyRecord: true },
  ],
  transitions: [
    { action: "awaitCustomer", label: L("Wait for customer", "Vent på kunde"), from: "open", to: "pending" },
    { action: "resume", label: L("Customer replied", "Kunden har svart"), from: "pending", to: "open" },
    {
      action: "resolve",
      label: L("Resolve", "Løs"),
      from: ["open", "pending"],
      to: "resolved",
      tone: "success",
      inputDto: "ResolveTicket",
      effects: [{ kind: "setFields", target: "self", values: { resolution: e.input("resolution"), resolvedAt: e.ctx.now } }],
    },
    {
      action: "reopen",
      label: L("Reopen", "Gjenåpne"),
      from: "resolved",
      to: "open",
      requireReason: true,
      effects: [{ kind: "setFields", target: "self", values: { resolution: e.lit(null), resolvedAt: e.lit(null) } }],
    },
    {
      action: "close",
      label: L("Close", "Lukk"),
      from: "resolved",
      to: "closed",
      permission: "ticket.close",
      tone: "danger",
      confirm: L("A closed ticket can no longer be changed.", "En lukket sak kan ikke endres."),
    },
  ],
});

export const helpdeskApp = defineApp({
  app: {
    id: "helpdesk",
    name: L("Helpdesk", "Kundeservice"),
    version: "0.1.0",
    description: L("A support desk for small teams.", "Kundeservice for små team."),
  },
  i18n: { defaultLocale: "en", supportedLocales: ["en", "nb"] },
  enums: { TicketStatus, TicketPriority },
  entities: { Team, Customer, Ticket },
  stateMachines: { TicketFlow },
  dtos: {
    TeamRead: dto.fromEntity({ sourceEntity: "Team", direction: "read", includeMeta: ["id", "timestamps"] }),
    TeamWrite: dto.fromEntity({ sourceEntity: "Team", direction: "write" }),
    CustomerRead: dto.fromEntity({ sourceEntity: "Customer", direction: "read", includeMeta: true }),
    CustomerWrite: dto.fromEntity({ sourceEntity: "Customer", direction: "write" }),
    TicketRead: dto.fromEntity({ sourceEntity: "Ticket", direction: "read", includeMeta: true }),
    TicketWrite: dto.fromEntity({ sourceEntity: "Ticket", direction: "write", requireVersion: true }),
    ResolveTicket: dto.define({
      direction: "write",
      fields: {
        resolution: f.text({ label: L("How was it resolved?", "Hvordan ble saken løst?"), maxLength: 2000, minLength: 5, required: true }),
      },
    }),
  },
  security: {
    tenancy: {
      mode: "sharedSchema",
      allowSelfServiceSignup: true,
      limits: { maxUsers: { counts: "users" }, maxTickets: { counts: "rows", entity: "Ticket", per: "month", label: L("tickets", "saker") } },
      plans: [
        { key: "free", label: L("Free", "Gratis"), features: [], limits: { maxUsers: 5, maxTickets: 100 } },
        { key: "team", label: L("Team", "Team"), features: ["teams"], limits: { maxUsers: 25 } },
      ],
    },
    authSchemes: [{ kind: "sessionCookie", cookieName: "helpdesk_session", ttlMinutes: 720, sameSite: "lax" }],
    passwordPolicy: { minLength: 10 },
    audit: { enabled: true, immutableLog: true },
    permissions: {
      "team.read": { description: L("See teams", "Se team") },
      "team.manage": { description: L("Create and change teams", "Opprette og endre team") },
      "customer.read": { description: L("See customers", "Se kunder"), scopes: ["own", "team", "all"] },
      "customer.write": { description: L("Create and change customers", "Opprette og endre kunder"), scopes: ["own", "team", "all"] },
      "ticket.read": { description: L("See tickets", "Se saker"), scopes: ["own", "team", "all"] },
      "ticket.write": { description: L("Create and change tickets", "Opprette og endre saker"), scopes: ["own", "team", "all"] },
      "ticket.close": { description: L("Close resolved tickets", "Lukke løste saker"), scopes: ["team", "all"], sensitive: true },
    },
    roles: {
      admin: { label: L("Administrator", "Administrator"), isAdmin: true, grants: { "*": "all" } },
      lead: {
        label: L("Team lead", "Teamleder"),
        grants: {
          "team.read": true,
          "customer.read": "all",
          "customer.write": "team",
          "ticket.read": "team",
          "ticket.write": "team",
          "ticket.close": "team",
        },
      },
      agent: {
        label: L("Agent", "Saksbehandler"),
        grants: { "team.read": true, "customer.read": "team", "customer.write": "own", "ticket.read": "own", "ticket.write": "own" },
      },
      viewer: {
        label: L("Viewer", "Lesetilgang"),
        grants: { "team.read": true, "customer.read": "all", "ticket.read": "all" },
      },
    },
    rowPolicies: [
      { entity: "Customer", operations: ["read", "create", "update", "delete"], scopeMapping: { teamField: "teamId" } },
      { entity: "Ticket", operations: ["read", "create", "update", "delete", "transition"], scopeMapping: { teamField: "teamId" } },
      {
        // A confidential ticket is for its owner and workspace administrators only.
        entity: "Ticket",
        operations: ["read", "update", "transition"],
        rule: e.or(e.not(e.field<boolean>("confidential")), e.eq(e.field("ownerId"), e.ctx.actorId), e.ctx.isTenantAdmin),
      },
    ],
  },
  operations: {
    teams: op.resource({
      entity: "Team",
      readPermission: "team.read",
      writePermission: "team.manage",
      listDto: "TeamRead",
      detailDto: "TeamRead",
      createDto: "TeamWrite",
      updateDto: "TeamWrite",
      defaultSort: { field: "name", direction: "asc" },
      enableDelete: true,
    }),
    customers: op.resource({
      entity: "Customer",
      readPermission: "customer.read",
      writePermission: "customer.write",
      listDto: "CustomerRead",
      detailDto: "CustomerRead",
      createDto: "CustomerWrite",
      updateDto: "CustomerWrite",
      defaultSort: { field: "name", direction: "asc" },
      enableArchive: true,
    }),
    tickets: op.resource({
      entity: "Ticket",
      readPermission: "ticket.read",
      writePermission: "ticket.write",
      listDto: "TicketRead",
      detailDto: "TicketRead",
      createDto: "TicketWrite",
      updateDto: "TicketWrite",
      defaultSort: { field: "updatedAt", direction: "desc" },
      enableTransitions: true,
      enableHistory: true,
    }),
  },
  ui: {
    defaultRoute: "tickets",
    routes: {
      tickets: { path: "/tickets", view: "ticketList", permission: "ticket.read" },
      ticketNew: { path: "/tickets/new", view: "ticketForm", permission: "ticket.write" },
      ticketDetail: { path: "/tickets/:id", view: "ticketDetail", params: { id: f.string({ required: true }) }, permission: "ticket.read" },
      ticketEdit: { path: "/tickets/:id/edit", view: "ticketForm", params: { id: f.string({ required: true }) }, permission: "ticket.write" },
      customers: { path: "/customers", view: "customerList", permission: "customer.read" },
      customerNew: { path: "/customers/new", view: "customerForm", permission: "customer.write" },
      customerDetail: { path: "/customers/:id", view: "customerDetail", params: { id: f.string({ required: true }) }, permission: "customer.read" },
      customerEdit: { path: "/customers/:id/edit", view: "customerForm", params: { id: f.string({ required: true }) }, permission: "customer.write" },
      teams: { path: "/teams", view: "teamList", permission: "team.read" },
      teamNew: { path: "/teams/new", view: "teamForm", permission: "team.manage" },
      teamEdit: { path: "/teams/:id/edit", view: "teamForm", params: { id: f.string({ required: true }) }, permission: "team.manage" },
    },
    navigation: [
      {
        items: [
          { label: L("Tickets", "Saker"), route: "tickets", permission: "ticket.read" },
          { label: L("Customers", "Kunder"), route: "customers", permission: "customer.read" },
          { label: L("Teams", "Team"), route: "teams", permission: "team.read" },
        ],
      },
    ],
    views: {
      ticketList: view.list({
        title: L("Tickets", "Saker"),
        source: "tickets",
        searchable: true,
        filters: [{ field: "status" }, { field: "priority" }, { field: "customerId" }],
        columns: [
          { field: "subject", sortable: true, linkToRoute: "ticketDetail" },
          { field: "status", presentation: "badge", sortable: true },
          { field: "priority", presentation: "badge", sortable: true },
          { field: "customerId", presentation: "entityLink", linkToRoute: "customerDetail" },
          { field: "teamId", presentation: "entityLink" },
          { field: "dueDate", presentation: "date", sortable: true },
          { field: "updatedAt", presentation: "datetime", sortable: true },
        ],
        primaryAction: {
          id: "newTicket",
          label: L("New ticket", "Ny sak"),
          permission: "ticket.write",
          tone: "info",
          target: { kind: "navigate", route: "ticketNew" },
        },
        emptyState: {
          title: L("No tickets", "Ingen saker"),
          description: L("Tickets you may see will show up here.", "Saker du har tilgang til, vises her."),
        },
      }),
      ticketDetail: view.detail({
        title: L("Ticket", "Sak"),
        source: "tickets",
        titleField: "subject",
        statusField: "status",
        stateMachine: "TicketFlow",
        headerActions: [
          {
            id: "edit",
            label: L("Edit", "Endre"),
            permission: "ticket.write",
            visibleWhen: e.neq(e.field("status"), e.lit("closed")),
            target: { kind: "navigate", route: "ticketEdit", params: { id: e.field("id") } },
          },
        ],
        summaryMetrics: [
          { label: L("Priority", "Prioritet"), field: "priority", presentation: "badge" },
          { label: L("Due date", "Frist"), field: "dueDate", presentation: "date" },
        ],
        sections: [
          {
            id: "details",
            title: L("Details", "Detaljer"),
            kind: "fields",
            fields: [
              { field: "customerId", presentation: "entityLink" },
              { field: "teamId", presentation: "entityLink" },
              { field: "description", presentation: "multiline" },
              { field: "confidential", presentation: "boolean", visibleWhen: e.field<boolean>("confidential") },
              { field: "resolution", presentation: "multiline", visibleWhen: e.isNotNull(e.field("resolution")) },
              { field: "resolvedAt", presentation: "datetime", visibleWhen: e.isNotNull(e.field("resolvedAt")) },
              { field: "createdAt", presentation: "datetime" },
            ],
          },
          { id: "history", title: L("History", "Historikk"), kind: "history" },
        ],
      }),
      ticketForm: view.form({
        title: L("Ticket", "Sak"),
        submitOperation: "tickets",
        mode: "createOrEdit",
        conflictStrategy: "reloadAndWarn",
        onSuccess: { kind: "navigate", route: "tickets" },
        cancelAction: { kind: "navigate", route: "tickets" },
        sections: [
          {
            fields: [
              { field: "subject", span: "full" },
              { field: "customerId", presentation: "select", lookupOperation: "customers", lookupLabelField: "name", span: "half" },
              { field: "priority", presentation: "select", span: "half" },
              { field: "dueDate", span: "half" },
              { field: "confidential", presentation: "checkbox", span: "half" },
              { field: "description", presentation: "multiline", span: "full" },
            ],
          },
        ],
      }),
      customerList: view.list({
        title: L("Customers", "Kunder"),
        source: "customers",
        searchable: true,
        columns: [
          { field: "name", sortable: true, linkToRoute: "customerDetail" },
          { field: "company", sortable: true },
          { field: "email", presentation: "email" },
          { field: "phone" },
          { field: "monthlyFee", presentation: "currency" },
          { field: "teamId", presentation: "entityLink" },
        ],
        primaryAction: {
          id: "newCustomer",
          label: L("New customer", "Ny kunde"),
          permission: "customer.write",
          tone: "info",
          target: { kind: "navigate", route: "customerNew" },
        },
      }),
      customerDetail: view.detail({
        title: L("Customer", "Kunde"),
        source: "customers",
        titleField: "name",
        subtitleField: "company",
        headerActions: [
          {
            id: "edit",
            label: L("Edit", "Endre"),
            permission: "customer.write",
            target: { kind: "navigate", route: "customerEdit", params: { id: e.field("id") } },
          },
        ],
        sections: [
          {
            id: "contact",
            title: L("Contact", "Kontakt"),
            kind: "fields",
            fields: [
              { field: "email", presentation: "email" },
              { field: "phone" },
              { field: "monthlyFee", presentation: "currency" },
              { field: "teamId", presentation: "entityLink" },
              { field: "notes", presentation: "multiline" },
            ],
          },
          {
            id: "tickets",
            title: L("Tickets", "Saker"),
            kind: "relatedList",
            source: "tickets",
            columns: [
              { field: "subject", linkToRoute: "ticketDetail" },
              { field: "status", presentation: "badge" },
              { field: "priority", presentation: "badge" },
              { field: "updatedAt", presentation: "datetime" },
            ],
          },
        ],
      }),
      customerForm: view.form({
        title: L("Customer", "Kunde"),
        submitOperation: "customers",
        mode: "createOrEdit",
        onSuccess: { kind: "navigate", route: "customers" },
        cancelAction: { kind: "navigate", route: "customers" },
        sections: [
          {
            fields: [
              { field: "name", span: "half" },
              { field: "company", span: "half" },
              { field: "email", span: "half" },
              { field: "phone", span: "half" },
              { field: "monthlyFee", span: "half" },
              { field: "notes", presentation: "multiline", span: "full" },
            ],
          },
        ],
      }),
      teamList: view.list({
        title: L("Teams", "Team"),
        source: "teams",
        columns: [{ field: "name", sortable: true }, { field: "description" }],
        onRowClick: { kind: "navigate", route: "teamEdit", params: { id: e.field("id") } },
        primaryAction: {
          id: "newTeam",
          label: L("New team", "Nytt team"),
          permission: "team.manage",
          tone: "info",
          target: { kind: "navigate", route: "teamNew" },
        },
      }),
      teamForm: view.form({
        title: L("Team", "Team"),
        submitOperation: "teams",
        mode: "createOrEdit",
        onSuccess: { kind: "navigate", route: "teams" },
        cancelAction: { kind: "navigate", route: "teams" },
        sections: [{ fields: [{ field: "name", span: "half" }, { field: "description", span: "half" }] }],
      }),
    },
  },
});

export default helpdeskApp;
