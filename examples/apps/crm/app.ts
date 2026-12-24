import { defineFeatureApp, features } from "../../toolkit/index.ts";

/** A multi-tenant CRM, written at level 3. */
export const crm = defineFeatureApp({
  id: "crm",
  name: "CRM",
  locales: ["en", "nb"],
  tenants: "many",
  features: [
    features.contacts({ organization: "Organization" }),
    features.organizations(),
    features.deals({ about: ["Organization", "Contact"] }),
    features.tasks({ about: ["Contact", "Deal"] }),
    features.notes({ about: ["Contact", "Deal"] }),
  ],
});

export default crm;
