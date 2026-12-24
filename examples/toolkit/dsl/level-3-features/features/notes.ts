import { checkShape, object } from "../../../core/shape.ts";
import { f, type FieldDef } from "../../../core/types.ts";
import type { Feature } from "../types.ts";
import { aboutShape, connect, type About, type AboutField, type AboutName } from "./about.ts";

export interface NotesOptions<A extends About = About> {
  /** What a note can be about: `"Contact"`, or several, `["Contact", "Deal"]`. The page of each then lists its notes. */
  readonly about?: A;
}

const optionsShape = object<NotesOptions>({}, { about: aboutShape }, { what: "the options of features.notes", example: '{ about: "Contact" }' });

type NoteField<A> = "title" | "text" | AboutField<A>;

/**
 * What was said and agreed, newest first. Brings `Note`, with the fields
 * `title` and `text`, and a reference for each entity under `about`. A member
 * may read and write, a viewer only read; deleting is for the administrator.
 */
export const notes = <const A extends About = never>(options: NotesOptions<A> = {}): Feature<"notes", "Note", AboutName<A>, NoteField<A>> => {
  const { diagnostics } = checkShape(options, optionsShape, "options");
  if (diagnostics.length > 0) return { name: "notes", entities: {} as Feature<"notes", "Note", AboutName<A>, NoteField<A>>["entities"], problems: diagnostics };
  const about = connect(options.about, "notes", "Note", ["title", "createdAt"]);
  return {
    name: "notes",
    needs: about.needs,
    adds: about.adds,
    entities: {
      Note: {
        label: { en: "Note", nb: "Notat" },
        pluralLabel: { en: "Notes", nb: "Notater" },
        traits: ["timestamps", "versioned"],
        displayField: "title",
        fields: {
          title: f.string({ label: { en: "Title", nb: "Tittel" }, maxLength: 140, required: true, sortable: true, searchable: true }),
          text: f.text({ label: { en: "Text", nb: "Tekst" }, maxLength: 10000, searchable: true }),
          ...about.fields,
        } as Readonly<Record<NoteField<A>, FieldDef>>,
        access: { read: true, write: true, delete: true },
        list: ["title", ...about.names, "createdAt"],
        filters: about.names,
        sort: { field: "createdAt", direction: "desc" },
        detail: [...about.names, "text", "createdAt", "createdBy"],
        form: ["title", ...about.names, "text"],
      },
    },
    can: { member: { Note: { read: true, write: true } }, viewer: { Note: { read: true } } },
  };
};
