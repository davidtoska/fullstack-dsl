import { defineFeatureApp, features } from "../../index.ts";

/** A multi-tenant CRM, written at level 3. */
export const crm = defineFeatureApp({
  id: "crm",
  name: "CRM",
  locales: ["en", "nb"],
  tenants: "many",
  features: [features.contacts(), features.tasks({ about: "Contact" })],
});

export default crm;
