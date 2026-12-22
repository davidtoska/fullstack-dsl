import { f } from "../../../core/types.ts";
import type { Feature } from "../types.ts";

/** A register of people: search, list, page and form. Brings `Contact`. */
export const contacts = (): Feature<"contacts", "Contact", never> => ({
  name: "contacts",
  entities: {
    Contact: {
      label: { en: "Contact", nb: "Kontakt" },
      pluralLabel: { en: "Contacts", nb: "Kontakter" },
      traits: ["timestamps"],
      displayField: "name",
      fields: {
        name: f.string({ label: { en: "Name", nb: "Navn" }, maxLength: 120, required: true, sortable: true, searchable: true }),
        email: f.email({ label: { en: "Email", nb: "E-post" }, searchable: true }),
        phone: f.string({ label: { en: "Phone", nb: "Telefon" }, maxLength: 32 }),
        company: f.string({ label: { en: "Company", nb: "Firma" }, maxLength: 120, sortable: true, searchable: true }),
      },
      access: { read: true, write: true, delete: true },
      list: ["name", "company", "email", "phone"],
      sort: { field: "name", direction: "asc" },
      detail: ["company", "email", "phone"],
      form: ["name", "company", "email", "phone"],
    },
  },
  can: { member: { Contact: { read: true, write: true } }, viewer: { Contact: { read: true } } },
});
