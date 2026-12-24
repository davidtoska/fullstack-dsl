import { defineFeatureClient, defineFeatureServer, defineFeatureSystem, features } from "../../toolkit/index.ts";

/** The CRM as one server with two clients, written at level 3. */
const server = defineFeatureServer({
  id: "crm",
  name: "CRM",
  locales: ["en", "nb"],
  tenants: "many",
  features: [features.contacts(), features.tasks({ about: "Contact" })],
});

export const crmSystem = defineFeatureSystem({
  server,
  clients: {
    office: defineFeatureClient(server, { label: { en: "Office", nb: "Kontor" }, platform: "web", roles: ["admin", "member"], features: ["contacts", "tasks"] }),
    // For looking up what to do next: no forms, because a viewer can change nothing.
    field: defineFeatureClient(server, { label: { en: "Field", nb: "Felt" }, platform: "mobile", roles: ["viewer"], features: ["tasks"] }),
  },
});

export default crmSystem;
