import { checkShape, object } from "../../../core/shape.ts";
import { nameOf } from "../../../core/shapes.ts";
import { f, type FieldDef } from "../../../core/types.ts";
import type { Feature } from "../types.ts";

export interface ContactsOptions<Organization extends string = string> {
  /**
   * The entity that says where a contact works, for example `Organization`
   * from `features.organizations()`. It takes the place of the text field
   * `company`, and its page lists the people who work there.
   */
  readonly organization?: Organization;
}

const optionsShape = object<ContactsOptions>({}, { organization: nameOf("the name of an entity", '"Organization"') }, { what: "the options of features.contacts", example: '{ organization: "Organization" }' });

type ContactField<O> = "name" | "email" | "phone" | ([O] extends [never] ? "company" : "organizationId");

/**
 * A register of people: search, list, page and form. Brings `Contact`, with
 * the fields `name`, `email`, `phone` and `company`. A member may read and
 * write, a viewer only read; deleting is for the administrator.
 */
export const contacts = <const Organization extends string = never>(options: ContactsOptions<Organization> = {}): Feature<"contacts", "Contact", Organization, ContactField<Organization>> => {
  const { diagnostics } = checkShape(options, optionsShape, "options");
  if (diagnostics.length > 0) return { name: "contacts", entities: {} as Feature<"contacts", "Contact", Organization, ContactField<Organization>>["entities"], problems: diagnostics };
  const { organization } = options;
  const work = organization === undefined ? "company" : "organizationId";
  return {
    name: "contacts",
    ...(organization !== undefined
      ? {
          needs: [organization],
          adds: { [organization]: { relations: { contacts: { kind: "hasMany", target: "Contact", foreignKey: "organizationId" } }, related: [{ relation: "contacts", columns: ["name", "email", "phone"] }] } },
        }
      : {}),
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
          ...(organization === undefined ? { company: f.string({ label: { en: "Company", nb: "Firma" }, maxLength: 120, sortable: true, searchable: true }) } : { organizationId: f.ref(organization, { filterable: true }) }),
        } as Readonly<Record<ContactField<Organization>, FieldDef>>,
        access: { read: true, write: true, delete: true },
        list: ["name", work, "email", "phone"],
        ...(organization !== undefined ? { filters: [work] } : {}),
        sort: { field: "name", direction: "asc" },
        detail: [work, "email", "phone"],
        form: ["name", work, "email", "phone"],
      },
    },
    can: { member: { Contact: { read: true, write: true } }, viewer: { Contact: { read: true } } },
  };
};
