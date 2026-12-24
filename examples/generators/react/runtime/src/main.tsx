import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { asProblem, call, encode, shown, typed, type Listed, type Problem, type Rec, type Session, type Values } from "./api";
import { plan } from "./app";
import type { Detail, Field, Form, Input, Link, Listing, Page, Transition } from "./plan";

/**
 * The client: signing in, and the pages of the plan. It decides nothing about
 * access. What a person may not do is left out where the session says so, and
 * the server refuses it whatever is shown here.
 */

const { words } = plan;

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

const at = (id: string, path: string): string => path.replace("{id}", encodeURIComponent(id)).replace(":id", encodeURIComponent(id));
const here = (): string => decodeHash(window.location.hash) || plan.home;
const decodeHash = (hash: string): string => hash.replace(/^#/, "");
const go = (path: string): void => {
  window.location.hash = path;
};

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The page an address leads to. One that is written out goes before one with an id in it: `/new` is no id. */
function find(path: string): { readonly page: Page; readonly id: string } | undefined {
  const parts = path.split("/");
  const found = plan.pages.filter(({ path: pattern }) => {
    const wanted = pattern.split("/");
    return wanted.length === parts.length && wanted.every((part, i) => (part === ":id" ? parts[i] !== "" : part === parts[i]));
  });
  const page = found.find((candidate) => !candidate.path.includes(":id")) ?? found[0];
  return page && { page, id: decoded(parts[page.path.split("/").indexOf(":id")] ?? "") };
}

// ---------------------------------------------------------------------------
// Names of what is referred to
// ---------------------------------------------------------------------------

type Names = Readonly<Record<string, readonly { readonly value: string; readonly label: string }[]>>;

/** Asks for the names the fields need. Where they cannot be had, the key is shown in their place. */
function useNames(fields: readonly Field[]): Names {
  const [names, setNames] = useState<Names>({});
  useEffect(() => {
    let left = false;
    for (const lookup of new Map(fields.flatMap(({ lookup }) => (lookup === null ? [] : [[lookup.url, lookup]]))).values()) {
      call<Listed>("GET", lookup.url).then(
        ({ items }) => left || setNames((known) => ({ ...known, [lookup.url]: items.map((item) => ({ value: String(item[lookup.key]), label: String(item[lookup.label]) })) })),
        () => undefined,
      );
    }
    return () => {
      left = true;
    };
  }, [fields]);
  return names;
}

const choices = (field: Field, names: Names): Names[string] =>
  field.kind === "bool" ? [{ value: "true", label: words.yes }, { value: "false", label: words.no }] : field.lookup !== null ? (names[field.lookup.url] ?? []) : field.choices;

/** A value in words: the name of what it refers to, and the label of a choice. */
function inWords(field: Field, record: Rec, names: Names): string {
  const value = shown(field.kind, record[field.name]);
  return choices(field, names).find((choice) => choice.value === value)?.label ?? value;
}

// ---------------------------------------------------------------------------
// Parts
// ---------------------------------------------------------------------------

interface Here {
  readonly session: Session;
  /** Told when the server says that nobody is signed in. */
  readonly onProblem: (problem: Problem) => void;
}

const allowed = (session: Session, permission: string): boolean => permission === "" || Object.hasOwn(session.permissions, permission);

const Trouble = ({ problem }: { readonly problem: Problem | undefined }): ReactNode => problem && <p className="problem" role="alert">{problem.message}</p>;

const LinkTo = ({ link, id, session }: { readonly link: Link | null; readonly id: string; readonly session: Session }): ReactNode =>
  link !== null && allowed(session, link.permission) && <a className="button main" href={`#${at(id, link.path)}`}>{link.label}</a>;

function Control({ input, names, value, problem, onChange }: { readonly input: Input; readonly names: Names; readonly value: string; readonly problem: string | undefined; readonly onChange: (value: string) => void }): ReactNode {
  const message = problem !== undefined && <span className="problem">{problem}</span>;
  if (input.kind === "bool") {
    return (
      <label className="check">
        <input type="checkbox" checked={value === "true"} onChange={(event) => onChange(String(event.target.checked))} />
        {input.label}
        {message}
      </label>
    );
  }
  const common = { value, required: input.required, onChange: (event: { readonly target: { readonly value: string } }) => onChange(event.target.value) };
  const type = { number: "number", date: "date", datetime: "datetime-local", time: "time" }[input.kind as string] ?? "text";
  return (
    <label>
      {input.kind === "datetime" ? `${input.label} (UTC)` : input.label}
      {input.kind === "multiline" ? (
        <textarea {...common} />
      ) : input.kind === "enum" || input.kind === "ref" ? (
        <Select {...common} empty={words.none} options={choices(input, names)} />
      ) : (
        <input type={type} {...(type === "number" ? { step: "any" } : {})} {...(input.kind === "decimal" ? { inputMode: "decimal" as const } : {})} {...common} />
      )}
      {message}
    </label>
  );
}

function Select({ empty, options, ...rest }: { readonly empty: string; readonly options: Names[string]; readonly value: string; readonly required?: boolean; readonly onChange: (event: { readonly target: { readonly value: string } }) => void }): ReactNode {
  return (
    <select {...rest}>
      <option value="">{empty}</option>
      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  );
}

const initial = (inputs: readonly Input[]): Values => Object.fromEntries(inputs.map((input) => [input.name, input.initial]));

/** What was typed. A field that is empty is left out, which the API takes for no value. */
const sent = (inputs: readonly Input[], values: Values): Record<string, unknown> =>
  Object.fromEntries(inputs.filter((input) => input.kind === "bool" || (values[input.name] ?? "") !== "").map((input) => [input.name, encode(input.kind, values[input.name] ?? "")]));

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

function ListPage({ view, session, onProblem }: Here & { readonly view: Listing }): ReactNode {
  const [asked, setAsked] = useState<Values>({});
  const [text, setText] = useState("");
  const [items, setItems] = useState<readonly Rec[]>();
  const [next, setNext] = useState<string>();
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const [fields] = useState(() => [...view.columns, ...view.filters]);
  const names = useNames(fields);

  const fetchRows = useCallback(
    async (place: string | undefined, current: () => boolean) => {
      setBusy(true);
      setProblem(undefined);
      const query = new URLSearchParams(Object.entries(asked).filter(([, value]) => value !== ""));
      if (place !== undefined) query.set(view.offset ? "page" : "cursor", place);
      try {
        const listed = await call<Listed>("GET", `${view.endpoint}${query.size > 0 ? `?${query}` : ""}`);
        if (!current()) return;
        setItems((before) => {
          const all = [...(place === undefined ? [] : (before ?? [])), ...listed.items];
          setNext(view.offset ? (listed.items.length > 0 && all.length < (listed.total ?? 0) ? String(Number(place ?? 1) + 1) : undefined) : (listed.nextCursor ?? undefined));
          return all;
        });
      } catch (cause) {
        if (!current()) return;
        setProblem(asProblem(cause));
        onProblem(asProblem(cause));
      }
      setBusy(false);
    },
    [asked, view, onProblem],
  );
  useEffect(() => {
    let left = false;
    setItems(undefined);
    setNext(undefined);
    void fetchRows(undefined, () => !left);
    return () => {
      left = true;
    };
  }, [fetchRows]);

  return (
    <>
      <div className="bar">
        <h1>{view.title}</h1>
        <LinkTo link={view.create} id="" session={session} />
      </div>
      <Trouble problem={problem} />
      <div className="bar">
        {view.search && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              setAsked({ ...asked, q: text.trim() });
            }}
          >
            <label>
              {words.search}
              <input type="search" value={text} onChange={(event) => setText(event.target.value)} />
            </label>
          </form>
        )}
        {view.filters.map((field) => (
          <label key={field.name}>
            {field.label}
            <Select empty={words.all} options={choices(field, names)} value={asked[field.name] ?? ""} onChange={(event) => setAsked({ ...asked, [field.name]: event.target.value })} />
          </label>
        ))}
      </div>
      {items === undefined ? (
        busy && <p className="quiet">{words.loading}</p>
      ) : items.length === 0 ? (
        <p className="quiet">{view.empty}</p>
      ) : (
        <div className="card scroll">
          <table>
            <thead>
              <tr>{view.columns.map((field) => <th key={field.name} scope="col">{field.label}</th>)}</tr>
            </thead>
            <tbody>
              {items.map((record) => (
                <tr key={String(record[view.key])}>
                  {view.columns.map((field, i) => (
                    <td key={field.name}>
                      {i === 0 && view.open !== "" ? <a href={`#${at(String(record[view.key]), view.open)}`}>{inWords(field, record, names)}</a> : field.kind === "enum" ? <span className="badge">{inWords(field, record, names)}</span> : inWords(field, record, names)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {next !== undefined && <button type="button" disabled={busy} onClick={() => void fetchRows(next, () => true)}>{words.more}</button>}
    </>
  );
}

/** One record, read again whenever `again` is called. */
function useRecord(url: string | undefined, onProblem: Here["onProblem"]) {
  const [record, setRecord] = useState<Rec>();
  const [problem, setProblem] = useState<Problem>();
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (url === undefined) return undefined;
    let left = false;
    call<Rec>("GET", url).then(
      (found) => left || setRecord(found),
      (cause: unknown) => {
        if (left) return;
        setProblem(asProblem(cause));
        onProblem(asProblem(cause));
      },
    );
    return () => {
      left = true;
    };
  }, [url, round, onProblem]);
  return { record, problem, again: () => setRound((n) => n + 1) };
}

function DetailPage({ view, id, session, onProblem }: Here & { readonly view: Detail; readonly id: string }): ReactNode {
  const { record, problem, again } = useRecord(at(id, view.endpoint), onProblem);
  const [doing, setDoing] = useState<Transition>();
  const [values, setValues] = useState<Values>({});
  const [refused, setRefused] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const [fields] = useState(() => [...view.fields, ...view.transitions.flatMap((transition) => transition.inputs)]);
  const names = useNames(fields);
  if (record === undefined) return problem !== undefined ? <Trouble problem={problem} /> : <p className="quiet">{words.loading}</p>;

  const state = view.state && typed(view.state.kind, record[view.state.name]);
  const possible = view.transitions.filter((transition) => allowed(session, transition.permission) && (state === null || transition.from.includes(state)));
  const perform = async (transition: Transition, given: Values): Promise<void> => {
    setBusy(true);
    setRefused(undefined);
    try {
      await call("POST", at(id, transition.endpoint), sent(transition.inputs, given));
      setDoing(undefined);
      again();
    } catch (cause) {
      setRefused(asProblem(cause));
      onProblem(asProblem(cause));
    }
    setBusy(false);
  };
  const begin = (transition: Transition): void => {
    setRefused(undefined);
    if (transition.inputs.length === 0 && transition.confirm === "") return void perform(transition, {});
    setValues(initial(transition.inputs));
    setDoing(transition);
  };

  return (
    <>
      <div className="bar">
        <h1>{typed("text", record[view.titleField])}</h1>
        {view.state && <span className="badge">{inWords(view.state, record, names)}</span>}
        <LinkTo link={view.edit} id={id} session={session} />
      </div>
      <Trouble problem={refused ?? problem} />
      <div className="card">
        <dl>
          {view.fields.map((field) => (
            <div key={field.name} style={{ display: "contents" }}>
              <dt>{field.label}</dt>
              <dd>{inWords(field, record, names)}</dd>
            </div>
          ))}
        </dl>
      </div>
      {doing !== undefined ? (
        <form
          className="card"
          onSubmit={(event) => {
            event.preventDefault();
            void perform(doing, values);
          }}
        >
          {doing.confirm !== "" && <p>{doing.confirm}</p>}
          {doing.inputs.map((input) => <Control key={input.name} input={input} names={names} value={values[input.name] ?? ""} problem={refused?.fields[input.name]} onChange={(value) => setValues({ ...values, [input.name]: value })} />)}
          <div className="bar">
            <button className="main" disabled={busy}>{doing.label}</button>
            <button type="button" onClick={() => setDoing(undefined)}>{words.cancel}</button>
          </div>
        </form>
      ) : (
        <div className="bar">{possible.map((transition) => <button key={transition.endpoint} type="button" disabled={busy} onClick={() => begin(transition)}>{transition.label}</button>)}</div>
      )}
    </>
  );
}

function FormPage({ view, id, onProblem }: Here & { readonly view: Form; readonly id: string }): ReactNode {
  const { record, problem } = useRecord(view.edits ? at(id, view.endpoint) : undefined, onProblem);
  const [changed, setChanged] = useState<Values>({});
  const [refused, setRefused] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const names = useNames(view.inputs);
  if (view.edits && record === undefined) return problem !== undefined ? <Trouble problem={problem} /> : <p className="quiet">{words.loading}</p>;

  const values: Values = { ...(record === undefined ? initial(view.inputs) : Object.fromEntries(view.inputs.map((input) => [input.name, typed(input.kind, record[input.from])]))), ...changed };
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setRefused(undefined);
    const version = record?.["version"];
    const carried = Object.fromEntries(view.carried.flatMap(([name, from]) => (record !== undefined && Object.hasOwn(record, from) ? [[name, record[from]]] : [])));
    try {
      await call(
        view.edits ? "PUT" : "POST",
        at(id, view.endpoint),
        { ...carried, ...sent(view.inputs, values), ...(view.version === "body" ? { version } : {}) },
        view.version === "header" ? { "if-match": `"${String(version)}"` } : {},
      );
      go(view.back === "" ? plan.home : view.back);
    } catch (cause) {
      setRefused(asProblem(cause));
      onProblem(asProblem(cause));
    }
    setBusy(false);
  };

  return (
    <>
      <div className="bar">
        <h1>{view.title}</h1>
      </div>
      <Trouble problem={refused} />
      <form className="card" onSubmit={(event) => void save(event)}>
        {view.inputs.map((input) => <Control key={input.name} input={input} names={names} value={values[input.name] ?? ""} problem={refused?.fields[input.name]} onChange={(value) => setChanged({ ...changed, [input.name]: value })} />)}
        <div className="bar">
          <button className="main" disabled={busy}>{view.submit}</button>
          <a className="button" href={`#${view.back}`}>{words.cancel}</a>
        </div>
      </form>
    </>
  );
}

// ---------------------------------------------------------------------------
// The application
// ---------------------------------------------------------------------------

function SignIn({ told, onSession }: { readonly told: Problem | undefined; readonly onSession: (session: Session) => void }): ReactNode {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState(told);
  const [busy, setBusy] = useState(false);
  const signIn = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setProblem(undefined);
    try {
      onSession(await call<Session>("POST", "/api/session", { email, password }));
    } catch (cause) {
      setPassword("");
      setProblem(asProblem(cause));
      setBusy(false);
    }
  };
  return (
    <main className="narrow">
      <form className="card" onSubmit={(event) => void signIn(event)}>
        <div className="bar">
          <h1>{plan.title}</h1>
        </div>
        <Trouble problem={problem} />
        <label>
          {words.email}
          <input type="email" name="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} />
        </label>
        <label>
          {words.password}
          <input type="password" name="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} />
        </label>
        <button className="main" disabled={busy}>{words.signIn}</button>
      </form>
    </main>
  );
}

function Screen({ path, ...rest }: Here & { readonly path: string }): ReactNode {
  const { session } = rest;
  if (plan.roles.length > 0 && !plan.roles.some((role) => session.roles.includes(role))) return <p>{words.wrongClient}</p>;
  if (session.mustChangePassword) return <p>{words.mustChange}</p>;
  const found = find(path);
  if (found === undefined) return <p>{words.notFound}</p>;
  const { page, id } = found;
  if (!allowed(session, page.permission)) return <p>{words.noAccess}</p>;
  // The address is the key, so that nothing of one page is left in the next.
  if (page.view.kind === "list") return <ListPage key={path} view={page.view} {...rest} />;
  if (page.view.kind === "detail") return <DetailPage key={path} view={page.view} id={id} {...rest} />;
  return <FormPage key={path} view={page.view} id={id} {...rest} />;
}

function App(): ReactNode {
  const [session, setSession] = useState<Session | null>();
  const [problem, setProblem] = useState<Problem>();
  const [path, setPath] = useState(here);
  useEffect(() => {
    const moved = (): void => setPath(here());
    window.addEventListener("hashchange", moved);
    return () => window.removeEventListener("hashchange", moved);
  }, []);
  useEffect(() => {
    call<Session>("GET", "/api/session").then(setSession, (cause: unknown) => {
      // That nobody is signed in yet is not a problem.
      if (asProblem(cause).status !== 401) setProblem(asProblem(cause));
      setSession(null);
    });
  }, []);
  const onProblem = useCallback((found: Problem) => {
    if (found.status !== 401) return;
    setProblem(found);
    setSession(null);
  }, []);

  if (session === undefined) return <main><p className="quiet">{words.loading}</p></main>;
  if (session === null) {
    return (
      <SignIn
        told={problem}
        onSession={(started) => {
          setProblem(undefined);
          setSession(started);
        }}
      />
    );
  }
  const admitted = plan.roles.length === 0 || plan.roles.some((role) => session.roles.includes(role));
  const signOut = (): void => {
    call("DELETE", "/api/session").then(
      () => setSession(null),
      (cause: unknown) => setProblem(asProblem(cause)),
    );
  };
  return (
    <>
      <header>
        <strong>{plan.title}</strong>
        <nav>{plan.menu.filter((link) => admitted && allowed(session, link.permission)).map((link) => <a key={link.path} href={`#${link.path}`}>{link.label}</a>)}</nav>
        <span className="quiet">{session.user.name}</span>
        <button type="button" onClick={signOut}>{words.signOut}</button>
      </header>
      <main>
        <Trouble problem={problem} />
        <Screen path={path} session={session} onProblem={onProblem} />
      </main>
    </>
  );
}

const root = document.getElementById("root");
if (root !== null) createRoot(root).render(<App />);
