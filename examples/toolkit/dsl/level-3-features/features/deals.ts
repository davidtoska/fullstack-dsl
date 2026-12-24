import { checkShape, object } from "../../../core/shape.ts";
import { nameOf } from "../../../core/shapes.ts";
import { f, type FieldDef } from "../../../core/types.ts";
import type { Feature } from "../types.ts";
import { aboutShape, connect, type About, type AboutField, type AboutName } from "./about.ts";

export interface DealsOptions<A extends About = About> {
  /** Who a deal is with: `"Contact"`, or several, `["Organization", "Contact"]`. The page of each then lists its deals. */
  readonly about?: A;
  /** The currency of the value. Default `EUR`. */
  readonly currency?: string;
}

const optionsShape = object<DealsOptions>({}, { about: aboutShape, currency: nameOf("a currency", '"EUR"') }, { what: "the options of features.deals", example: '{ about: "Organization", currency: "NOK" }' });

type DealField<A> = "title" | "value" | "expectedClose" | AboutField<A>;

/**
 * Sales under way, from the first contact until they are won or lost. Brings
 * `Deal`, with the fields `title`, `value` and `expectedClose`, a reference
 * for each entity under `about`, and the states open, offered, won and lost. A
 * member may read, write and move a deal along, a viewer only read; deleting
 * is for the administrator.
 */
export const deals = <const A extends About = never>(options: DealsOptions<A> = {}): Feature<"deals", "Deal", AboutName<A>, DealField<A>> => {
  const { diagnostics } = checkShape(options, optionsShape, "options");
  if (diagnostics.length > 0) return { name: "deals", entities: {} as Feature<"deals", "Deal", AboutName<A>, DealField<A>>["entities"], problems: diagnostics };
  const about = connect(options.about, "deals", "Deal", ["title", "status", "value"]);
  return {
    name: "deals",
    needs: about.needs,
    adds: about.adds,
    entities: {
      Deal: {
        label: { en: "Deal", nb: "Salg" },
        pluralLabel: { en: "Deals", nb: "Salg" },
        traits: ["timestamps", "versioned"],
        displayField: "title",
        fields: {
          title: f.string({ label: { en: "Title", nb: "Tittel" }, maxLength: 140, required: true, sortable: true, searchable: true }),
          value: f.money({ label: { en: "Value", nb: "Verdi" }, defaultCurrency: options.currency ?? "EUR", minMinor: 0 }),
          expectedClose: f.date({ label: { en: "Expected close", nb: "Ventes avsluttet" }, sortable: true }),
          ...about.fields,
        } as Readonly<Record<DealField<A>, FieldDef>>,
        lifecycle: {
          initial: "open",
          states: {
            open: { label: { en: "Open", nb: "Åpent" }, tone: "info" },
            offered: { label: { en: "Offer sent", nb: "Tilbud sendt" }, tone: "warning" },
            won: { label: { en: "Won", nb: "Vunnet" }, tone: "success" },
            lost: { label: { en: "Lost", nb: "Tapt" }, tone: "neutral" },
          },
          transitions: {
            offer: { label: { en: "Offer sent", nb: "Tilbud sendt" }, from: "open", to: "offered" },
            win: { label: { en: "Mark as won", nb: "Marker som vunnet" }, from: ["open", "offered"], to: "won", tone: "success" },
            lose: { label: { en: "Mark as lost", nb: "Marker som tapt" }, from: ["open", "offered"], to: "lost" },
            reopen: { label: { en: "Reopen", nb: "Gjenåpne" }, from: ["won", "lost"], to: "open" },
          },
        },
        access: { read: true, write: true, delete: true },
        list: ["title", "status", ...about.names, "value", "expectedClose"],
        filters: ["status", ...about.names],
        sort: { field: "expectedClose", direction: "asc" },
        summary: ["value"],
        detail: [...about.names, "expectedClose", "createdAt"],
        form: ["title", ...about.names, "value", "expectedClose"],
      },
    },
    can: { member: { Deal: { read: true, write: true } }, viewer: { Deal: { read: true } } },
  };
};
