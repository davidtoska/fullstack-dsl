import { own } from "../../core/naming.ts";
import { isHidden, type FieldDef, type TypeDescriptor } from "../../core/types.ts";
import type { CompactEntity } from "./types.ts";

/**
 * What can be read out of an entity's fields when the author leaves it to the
 * conventions: the field a record is known by, and with `screens: "auto"` its
 * list, its page and its form. What the author wrote always comes first.
 */

type FieldAction = "read" | "write";
/** Whether anybody using the screens may see, or set, a field. */
type Open = (field: string, how: FieldAction) => boolean;

/** Kinds that fit in a cell of a table. */
const SHORT_KINDS: ReadonlySet<TypeDescriptor["kind"]> = new Set(["string", "int", "decimal", "float", "bool", "date", "datetime", "time", "duration", "money", "enum", "ref"]);
/** Kinds with no ordinary control in a form. */
const WITHOUT_CONTROL: ReadonlySet<TypeDescriptor["kind"]> = new Set(["struct", "list", "map", "json", "file", "bytes"]);
const COLUMNS_BESIDE_THE_NAME = 5;

/** Whether a field can be a column of a list without being asked for there. */
export const fitsInList = (def: FieldDef): boolean => !isHidden(def) && def.detailOnly !== true && SHORT_KINDS.has(def.type.kind) && !(def.type.kind === "string" && def.type.format === "uuid");
/** Whether a field can be filled in by the one who saves the record. */
export const fitsInForm = (def: FieldDef): boolean =>
  def.readOnly !== true && def.computed === undefined && (def.required === true || (!isHidden(def) && !WITHOUT_CONTROL.has(def.type.kind)));

/** The name of a field in a `list`, `detail` or `form`; nothing for a section break. */
export const fieldOf = (entry: string | object): string | undefined => (typeof entry === "string" ? entry : "field" in entry && typeof entry.field === "string" ? entry.field : undefined);

/**
 * The field a record is known by: its heading, its link in other lists, its
 * line in a dropdown. The one given; otherwise a field called name, title or
 * subject, the first column that is a line of text, or the first line of text
 * that must be filled in. Since the name of a record is shown to everyone who
 * may read it, a field that some may not see is never chosen.
 */
export function displayFieldOf(source: CompactEntity): string | undefined {
  if (source.displayField !== undefined) return source.displayField;
  const suits = (name: string | undefined): name is string => {
    const def = name !== undefined ? own(source.fields, name) : undefined;
    return name !== undefined && def?.type.kind === "string" && fitsInList(def) && own(source.fieldAccess, name)?.read === undefined;
  };
  const required = Object.keys(source.fields).filter((name) => own(source.fields, name)?.required === true);
  return ["name", "title", "subject", ...(source.list ?? []).map(fieldOf), ...required].find(suits);
}

/** Writes out the screens of an entity that has `screens: "auto"`. Those written already stand. */
export function withAutoScreens(source: CompactEntity, mayWrite: boolean, open: Open = () => true): CompactEntity {
  const { screens: _screens, ...entity } = source;
  const name = displayFieldOf(source);
  const state = source.lifecycle !== undefined ? (source.lifecycle.field ?? "status") : undefined;
  const numbered = new Set(source.sequences?.map((sequence) => sequence.field));
  const fields = Object.entries(source.fields).filter(([field]) => field !== name && field !== state);

  // A column that is empty for some of those who read the list is left to the record's own page.
  const columns = fields.filter(([field, def]) => fitsInList(def) && own(source.fieldAccess, field)?.read === undefined).map(([field]) => field);
  const readable = fields.filter(([field, def]) => !isHidden(def) && open(field, "read")).map(([field]) => field);
  const named = [name, state].filter((field) => field !== undefined);
  const list = [...named, ...columns.slice(0, COLUMNS_BESIDE_THE_NAME)];

  const writable = Object.entries(source.fields).filter(([field, def]) => field !== state && !numbered.has(field) && fitsInForm(def) && open(field, "read") && open(field, "write"));
  const form = [...writable.filter(([, def]) => def.required === true), ...writable.filter(([, def]) => def.required !== true)].map(([field]) => field);
  // The form that changes a record needs an address, which a key of several fields does not give.
  const addressed = source.primaryKey?.kind !== "composite" || source.update === false;

  return {
    ...entity,
    list: source.list ?? (list.length > 0 ? list : readable.slice(0, 1)),
    // The name is the heading of the page, so it is repeated only when there is nothing else to show.
    detail: source.detail ?? (readable.length > 0 ? readable : named),
    ...(source.form !== undefined ? { form: source.form } : mayWrite && addressed && form.length > 0 ? { form } : {}),
  };
}
