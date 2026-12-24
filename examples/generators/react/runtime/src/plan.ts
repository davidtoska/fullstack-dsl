/** What the specification decides about this client. `app.ts` holds the one value of the type `Plan`. */

export type Kind = "text" | "multiline" | "number" | "decimal" | "bool" | "date" | "datetime" | "time" | "enum" | "ref" | "money";

export interface Field {
  readonly name: string;
  readonly label: string;
  readonly kind: Kind;
  readonly choices: readonly { readonly value: string; readonly label: string }[];
  /** Where the records a reference points at are listed. */
  readonly lookup: { readonly url: string; readonly key: string; readonly label: string } | null;
}

export interface Input extends Field {
  readonly required: boolean;
  readonly initial: string;
  /** The property of the record it is read from. */
  readonly from: string;
}

export interface Link {
  readonly path: string;
  readonly label: string;
  readonly permission: string;
}

export interface Listing {
  readonly kind: "list";
  readonly title: string;
  readonly endpoint: string;
  readonly key: string;
  readonly offset: boolean;
  readonly search: boolean;
  readonly columns: readonly Field[];
  readonly filters: readonly Field[];
  readonly empty: string;
  readonly open: string;
  readonly create: Link | null;
}

export interface Transition {
  readonly endpoint: string;
  readonly label: string;
  readonly from: readonly string[];
  readonly permission: string;
  readonly confirm: string;
  readonly inputs: readonly Input[];
}

export interface Detail {
  readonly kind: "detail";
  readonly endpoint: string;
  readonly titleField: string;
  readonly fields: readonly Field[];
  readonly state: Field | null;
  readonly edit: Link | null;
  readonly transitions: readonly Transition[];
}

export interface Form {
  readonly kind: "form";
  readonly title: string;
  readonly endpoint: string;
  readonly edits: boolean;
  readonly inputs: readonly Input[];
  /** Sent back as it was read: [name sent, name read]. */
  readonly carried: readonly (readonly [string, string])[];
  readonly version: "body" | "header" | "none";
  readonly submit: string;
  readonly back: string;
}

export interface Page {
  readonly path: string;
  readonly permission: string;
  readonly view: Listing | Detail | Form;
}

export interface Plan {
  readonly name: string;
  readonly title: string;
  readonly locale: string;
  readonly roles: readonly string[];
  readonly home: string;
  readonly menu: readonly Link[];
  readonly pages: readonly Page[];
  readonly words: Readonly<Record<"signIn" | "signOut" | "email" | "password" | "loading" | "empty" | "more" | "search" | "all" | "yes" | "no" | "none" | "save" | "cancel" | "reason" | "failed" | "wrongClient" | "noAccess" | "notFound" | "mustChange", string>>;
}
