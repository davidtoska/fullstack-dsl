import { defineCompactServer, defineEnum, e, f } from "../../toolkit/index.ts";

const L = (en: string, nb: string) => ({ en, nb });

/** The one server behind both clients: what a ticket is, how it moves, and who may do what with it. No screens. */
export const supportServer = defineCompactServer({
  app: { id: "support", name: L("Support", "Kundestøtte"), version: "0.1.0" },
  i18n: { defaultLocale: "en", supportedLocales: ["en", "nb"] },
  tenancy: { mode: "sharedSchema", allowSelfServiceSignup: true },
  enums: {
    Priority: defineEnum([
      { value: "normal", label: L("Normal", "Normal"), tone: "info" },
      { value: "urgent", label: L("Urgent", "Haster"), tone: "danger" },
    ]),
  },

  entities: {
    Team: {
      label: L("Team", "Team"),
      pluralLabel: L("Teams", "Team"),
      displayField: "name",
      fields: { name: f.string({ label: L("Name", "Navn"), maxLength: 60, required: true, unique: true, sortable: true }) },
      access: { read: true, write: true },
    },
    Ticket: {
      label: L("Ticket", "Sak"),
      pluralLabel: L("Tickets", "Saker"),
      // Whoever writes a ticket owns it, a customer as well as an agent.
      traits: ["owned", "timestamps", "versioned"],
      displayField: "subject",
      fields: {
        subject: f.string({ label: L("Subject", "Emne"), maxLength: 140, required: true, searchable: true, sortable: true }),
        description: f.text({ label: L("Description", "Beskrivelse"), maxLength: 5000 }),
        priority: f.enum("Priority", { label: L("Priority", "Prioritet"), required: true, default: "normal", filterable: true }),
        teamId: f.ref("Team", { label: L("Team", "Team"), filterable: true }),
        resolution: f.text({ label: L("Resolution", "Løsning"), maxLength: 2000, readOnly: true }),
        internalNote: f.text({ label: L("Internal note", "Internt notat"), maxLength: 5000 }),
      },
      lifecycle: {
        initial: "open",
        states: {
          open: { label: L("Open", "Åpen"), tone: "info" },
          resolved: { label: L("Resolved", "Løst"), tone: "success" },
        },
        transitions: {
          resolve: {
            label: L("Resolve", "Løs"),
            from: "open",
            to: "resolved",
            permission: "resolve",
            input: { resolution: f.text({ label: L("How was it resolved?", "Hvordan ble saken løst?"), maxLength: 2000, required: true }) },
            effects: [{ kind: "setFields", target: "self", values: { resolution: e.input("resolution") } }],
          },
          reopen: { label: L("Still a problem", "Fortsatt et problem"), from: "resolved", to: "open" },
        },
      },
      access: { read: ["own", "all"], write: ["own", "all"], resolve: true, triage: true },
      // The customer sees how urgent the ticket is and who has it, but the desk decides. The note is the desk's own.
      fieldAccess: {
        priority: { write: "triage" },
        teamId: { write: "triage" },
        internalNote: { read: "triage", write: "triage" },
      },
      sort: { field: "updatedAt", direction: "desc" },
    },
  },

  roles: {
    admin: { label: L("Administrator", "Administrator"), admin: true },
    agent: { label: L("Agent", "Saksbehandler"), can: { Team: { read: true }, Ticket: { read: "all", write: "all", resolve: true, triage: true } } },
    customer: { label: L("Customer", "Kunde"), can: { Ticket: { read: "own", write: "own" } } },
  },
});
