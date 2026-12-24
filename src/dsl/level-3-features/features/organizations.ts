import { f } from "../../../core/types.ts";
import type { Feature } from "../types.ts";

/**
 * A register of companies and other organisations. Brings `Organization`,
 * with the fields `name`, `website`, `email`, `phone` and `address`. Together
 * with `features.contacts({ organization: "Organization" })` its page lists
 * the people who work there. A member may read and write, a viewer only read;
 * deleting is for the administrator.
 */
export const organizations = (): Feature<"organizations", "Organization", never, "name" | "website" | "email" | "phone" | "address"> => ({
  name: "organizations",
  entities: {
    Organization: {
      label: { en: "Organization", nb: "Organisasjon" },
      pluralLabel: { en: "Organizations", nb: "Organisasjoner" },
      traits: ["timestamps"],
      displayField: "name",
      fields: {
        name: f.string({ label: { en: "Name", nb: "Navn" }, maxLength: 120, required: true, sortable: true, searchable: true }),
        website: f.url({ label: { en: "Website", nb: "Nettsted" }, maxLength: 200 }),
        email: f.email({ label: { en: "Email", nb: "E-post" }, searchable: true }),
        phone: f.string({ label: { en: "Phone", nb: "Telefon" }, maxLength: 32 }),
        address: f.text({ label: { en: "Address", nb: "Adresse" }, maxLength: 500 }),
      },
      access: { read: true, write: true, delete: true },
      list: ["name", "email", "phone"],
      sort: { field: "name", direction: "asc" },
      detail: ["website", "email", "phone", "address"],
      form: ["name", "website", "email", "phone", "address"],
    },
  },
  can: { member: { Organization: { read: true, write: true } }, viewer: { Organization: { read: true } } },
});
