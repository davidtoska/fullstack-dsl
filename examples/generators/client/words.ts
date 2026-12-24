/** The clients' own texts. Every one of them in English and Norwegian. */
export interface Words {
  readonly signIn: string;
  readonly signOut: string;
  readonly email: string;
  readonly password: string;
  readonly loading: string;
  readonly empty: string;
  readonly more: string;
  readonly search: string;
  readonly all: string;
  readonly yes: string;
  readonly no: string;
  readonly none: string;
  readonly save: string;
  readonly cancel: string;
  readonly reason: string;
  readonly failed: string;
  readonly wrongClient: string;
  readonly noAccess: string;
  readonly notFound: string;
  readonly mustChange: string;
}

/** Fields every entity can have, which the specification does not name. */
export const FIELD_NAMES: Readonly<Record<"en" | "nb", Readonly<Record<string, string>>>> = {
  en: { createdAt: "Created", updatedAt: "Changed", archivedAt: "Archived", ownerId: "Owner", createdBy: "Created by", updatedBy: "Changed by", position: "Position", version: "Version", id: "Id" },
  nb: { createdAt: "Opprettet", updatedAt: "Endret", archivedAt: "Arkivert", ownerId: "Eier", createdBy: "Opprettet av", updatedBy: "Endret av", position: "Plassering", version: "Versjon", id: "Id" },
};

export const WORDS: Readonly<Record<"en" | "nb", Words>> = {
  en: {
    signIn: "Sign in",
    signOut: "Sign out",
    email: "Email",
    password: "Password",
    loading: "Loading…",
    empty: "Nothing here yet.",
    more: "Show more",
    search: "Search",
    all: "All",
    yes: "Yes",
    no: "No",
    none: "None",
    save: "Save",
    cancel: "Cancel",
    reason: "Reason",
    failed: "The server gave no usable answer. Try again.",
    wrongClient: "This application is not made for your role.",
    noAccess: "You do not have access to this page.",
    notFound: "There is no such page.",
    mustChange: "Your password is temporary. Choose a new one in the server's own pages, and sign in again.",
  },
  nb: {
    signIn: "Logg inn",
    signOut: "Logg ut",
    email: "E-post",
    password: "Passord",
    loading: "Laster …",
    empty: "Ingenting her ennå.",
    more: "Vis flere",
    search: "Søk",
    all: "Alle",
    yes: "Ja",
    no: "Nei",
    none: "Ingen",
    save: "Lagre",
    cancel: "Avbryt",
    reason: "Begrunnelse",
    failed: "Serveren ga ikke noe brukbart svar. Prøv igjen.",
    wrongClient: "Denne applikasjonen er ikke laget for din rolle.",
    noAccess: "Du har ikke tilgang til denne siden.",
    notFound: "Denne siden finnes ikke.",
    mustChange: "Passordet ditt er midlertidig. Velg et nytt på serverens egne sider, og logg inn igjen.",
  },
};
