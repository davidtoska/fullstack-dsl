import { error, type Diagnostic } from "./diagnostics.ts";
import { closestMatch } from "./naming.ts";

/**
 * What a specification looks like, as data that can be checked at run time.
 *
 * TypeScript checks a specification while it is written, but a specification
 * is run by stripping its types, and much of what is run has never been type
 * checked. A property nobody knows would then be ignored without a word, and
 * `fieldAcess` or `tenancy: "shared"` would take a protection away. So every
 * level describes its own format with the shapes below, and what the author
 * wrote is held against them before anything reads it.
 *
 * A shape is tied to the type it describes: `object<ColumnDef>(required,
 * optional)` takes exactly the properties `ColumnDef` has, each with a shape of
 * exactly its type. A property added to a type, taken out of it, or given
 * another set of values, therefore fails the type check until its shape
 * follows.
 *
 * A check finds everything that is wrong and never throws, whatever it is given.
 */

/** What kind of name a key or a string is. */
export type NameRule = "identifier" | "dotted" | "state";

const NAME_RULES: Readonly<Record<NameRule, { readonly pattern: RegExp; readonly takes: string }>> = {
  // Names become table columns, properties in the API and parts of a path in a diagnostic.
  identifier: { pattern: /^[A-Za-z][A-Za-z0-9_]*$/, takes: "a name is a letter followed by letters, digits and _" },
  // Permissions and events are named in parts: `invoice.read`.
  dotted: { pattern: /^[A-Za-z][A-Za-z0-9_-]*([.:][A-Za-z0-9_-]+)*$/, takes: "it is letters, digits, _ and -, in parts joined by dots" },
  // A state is stored as a value, but it is also the key it is found under.
  state: { pattern: /^[A-Za-z0-9][A-Za-z0-9_-]*$/, takes: "a state is letters, digits, _ and -" },
};

/** Common wrong guesses: what to write instead, or, when it contains a space, a sentence saying what to do. */
type Guesses = Readonly<Record<string, string>>;

interface Described {
  /** What belongs here, in words: "a field". */
  readonly what?: string;
  /** How it is written; shown when something else stands in its place. */
  readonly example?: string;
  /** Advice about one particular wrong value. */
  readonly advice?: (value: unknown) => string | undefined;
  /** Reported in place of the general codes, here and in everything below. */
  readonly code?: string;
}

export interface ObjectNode extends Described {
  readonly type: "object";
  readonly required: Readonly<Record<string, ShapeNode>>;
  readonly optional: Readonly<Record<string, ShapeNode>>;
  /** Properties of which at least one must be given. */
  readonly some?: readonly string[];
  readonly guesses?: Guesses;
  /** The property that marks an object as one of these. Without the mark it is something else altogether, and is reported as that. */
  readonly is?: string;
  /** Names that belong nearby, for suggestions only: the options of a field's type. */
  readonly related?: (value: Readonly<Record<string, unknown>>) => { readonly names: readonly string[]; readonly guesses?: Guesses };
}

type ShapeNode = Described &
  (
    | { readonly type: "data" | "boolean" | "number" | "text" }
    | { readonly type: "string"; readonly name?: NameRule; readonly pattern?: RegExp; readonly filled?: true }
    | { readonly type: "oneOf"; readonly values: readonly (string | number | boolean)[]; readonly guesses?: Guesses }
    | { readonly type: "list"; readonly item: ShapeNode; readonly min: number; readonly by?: string }
    | { readonly type: "record"; readonly of: ShapeNode; readonly names?: NameRule }
    | ObjectNode
    | { readonly type: "variants"; readonly on: string; readonly of: Readonly<Record<string, ObjectNode>>; readonly guesses?: Guesses }
    | { readonly type: "choice"; readonly of: readonly ShapeNode[] }
    | { readonly type: "lazy"; readonly get: () => ShapeNode }
  );

/** The shape of a `T`. The second part exists only for the type checker, and makes a shape of anything but exactly `T` an error. */
export type Shape<T> = ShapeNode & { readonly __describes?: (value: T) => T };
type DescribedBy<T> = T extends Shape<infer V> ? V : never;

/** `__result` marks what an expression gives; it is a type and never written. */
type Written<T> = Exclude<keyof T, "__result">;
type OptionalOf<T> = { [K in Written<T>]-?: object extends Pick<T, K> ? K : never }[Written<T>];
type Table<T, K extends keyof T> = { readonly [P in K]-?: Shape<Exclude<T[P], undefined>> };
export type RequiredProps<T> = Table<T, Exclude<Written<T>, OptionalOf<T>>>;
export type OptionalProps<T> = Table<T, OptionalOf<T>>;

interface ObjectOptions<T> extends Described {
  readonly some?: readonly (keyof T & string)[];
  readonly is?: keyof T & string;
  readonly guesses?: Guesses;
  readonly related?: NonNullable<ObjectNode["related"]>;
}
type ObjectShape<T> = ObjectNode & { readonly __describes?: (value: T) => T };

// ---------------------------------------------------------------------------
// The parts a shape is put together from
// ---------------------------------------------------------------------------

/** Plain data that means nothing to the format: a default, a literal. */
export const data: Shape<unknown> = { type: "data" };
export const boolean: Shape<boolean> = { type: "boolean", what: "true or false" };
export const number: Shape<number> = { type: "number", what: "a number" };
export const text: Shape<string | Readonly<Record<string, string>>> = { type: "text", what: "a text", example: '"Task" or { en: "Task", nb: "Oppgave" }' };

type OpenString<T extends string> = string extends T ? T : never;
/** Any string. Refuses to describe a closed set, which `oneOf` does. */
export const string = <T extends string = string>(options: Described & { readonly name?: NameRule; readonly pattern?: RegExp; readonly filled?: true } = {}): Shape<OpenString<T>> => ({ type: "string", ...options });
/** A string of a given form, such as `Entity.verb`. */
export const matching = <T extends string>(pattern: RegExp, options: Described): Shape<T> => ({ type: "string", pattern, ...options });

export const oneOf = <const V extends string | number | boolean>(values: readonly V[], options: Described & { readonly guesses?: Guesses } = {}): Shape<NoInfer<V>> => ({ type: "oneOf", values, ...options });

/** `by` names the property an item is known by; it is then reported under that name instead of its number. */
export const list = <T>(item: Shape<T>, options: Described & { readonly min?: number; readonly by?: string } = {}): Shape<readonly T[]> => ({ type: "list", item, min: 0, ...options });
export const atLeastOne = <T>(item: Shape<T>, options: Described = {}): Shape<readonly [T, ...T[]]> => ({ type: "list", item, min: 1, ...options });

/** A list whose type says how many it holds at least. How many are asked for here is said apart, for the few places where fewer are reported later, in better words. */
export const tuple = <T extends readonly [unknown, ...unknown[]]>(min: number, item: Shape<T[number]>, options: Described = {}): Shape<T> => ({ type: "list", item, min, ...options });

/** Things by name. With `names`, the keys are names given here, which must be good ones; without, they refer to something. */
export const record = <T>(of: Shape<T>, options: Described & { readonly names?: NameRule } = {}): Shape<Readonly<Record<string, T>>> => ({ type: "record", of, ...options });

export const object = <T>(required: RequiredProps<T>, optional: OptionalProps<T>, options: ObjectOptions<T> = {}): ObjectShape<T> => ({ type: "object", required, optional, ...options });

/** Objects told apart by one property. */
export const variants = <T extends { readonly [K in D]: string }, D extends keyof T & string>(
  on: D,
  of: { readonly [K in T[D]]: ObjectShape<Omit<Extract<T, { readonly [P in D]: K }>, D>> },
  options: Described & { readonly guesses?: Guesses } = {},
): Shape<T> => ({ type: "variants", on, of, ...options });

/** One of several, told apart by what they are: a string, a list, an object. Between objects, the one with most properties in common. */
export const choice = <const S extends readonly Shape<never>[] | readonly ShapeNode[]>(of: S, options: Described = {}): Shape<DescribedBy<S[number]>> => ({ type: "choice", of, ...options });

/** For a shape that contains itself. */
export const lazy = <T>(get: () => Shape<T>): Shape<T> => ({ type: "lazy", get });

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

export interface ShapeReport {
  readonly diagnostics: readonly Diagnostic[];
  /** Every text given in several languages, with its place. */
  readonly texts: readonly { readonly path: string; readonly value: Readonly<Record<string, string>> }[];
}

type Plain = Readonly<Record<string, unknown>>;
type Report = (code: string, path: string, message: string, hint?: string) => void;

const isObject = (value: unknown): value is Plain => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
};

const quoteAll = (values: readonly unknown[]): string => values.map((value) => JSON.stringify(value)).join(", ");

function shown(value: unknown): string {
  if (typeof value === "function") return value.name !== "" ? `The function "${value.name}"` : "A function";
  if (Array.isArray(value)) return "A list";
  if (typeof value === "object" && value !== null) return isObject(value) ? "An object" : `A ${value.constructor.name}`;
  if (typeof value === "string") return JSON.stringify(value.length > 60 ? `${value.slice(0, 57)}...` : value);
  return value === undefined ? "Nothing" : String(value);
}

const suggestion = (written: string, known: Iterable<string>, guesses: Guesses | undefined): string | undefined => {
  const guess = guesses !== undefined && Object.hasOwn(guesses, written) ? guesses[written] : undefined;
  if (guess !== undefined) return guess.includes(" ") ? guess : `Did you mean "${guess}"?`;
  const close = closestMatch(written, known);
  return close !== undefined ? `Did you mean "${close}"?` : undefined;
};

/** Which shapes could describe a value of this kind at all. */
function admits(shape: ShapeNode, value: unknown): boolean {
  switch (shape.type) {
    case "data":
      return true;
    case "boolean":
    case "number":
      return typeof value === shape.type;
    case "string":
      return typeof value === "string";
    case "text":
      return typeof value === "string" || isObject(value);
    case "oneOf":
      return shape.values.some((known) => typeof known === typeof value);
    case "list":
      return Array.isArray(value);
    case "record":
    case "object":
    case "variants":
      return isObject(value);
    case "choice":
      return shape.of.some((option) => admits(option, value));
    case "lazy":
      return admits(shape.get(), value);
  }
}

export function checkShape(root: unknown, shape: Shape<never> | ShapeNode, at = ""): ShapeReport {
  const diagnostics: Diagnostic[] = [];
  const texts: { path: string; value: Readonly<Record<string, string>> }[] = [];
  /** What is being looked at, from the root and in: something found inside itself is a circle. */
  const inside = new Set<unknown>();
  const under = (path: string, key: string): string => (path === "" ? key : `${path}.${key}`);

  const visit = (value: unknown, node: ShapeNode, path: string, code: string | undefined): void => {
    const own = node.code ?? code;
    const report: Report = (general, place, message, hint) =>
      void diagnostics.push(error(own ?? general, place === "" ? "specification" : place, message, hint));
    const wrongType = (): void =>
      report("WRONG_TYPE", path, `${shown(value)} stands where ${node.what ?? NOUNS[node.type]} belongs.`, node.advice?.(value) ?? (node.type === "oneOf" && Object.hasOwn(node.guesses ?? {}, String(value)) ? suggestion(String(value), [], node.guesses) : undefined) ?? (node.example !== undefined ? `Write it like this: ${node.example}` : undefined));

    if (node.type === "lazy") return visit(value, node.get(), path, own);
    if (!admits(node, value)) return wrongType();
    if (node.type === "object" && node.is !== undefined) {
      const mark = node.required[node.is];
      if (mark?.type === "oneOf" && !mark.values.includes((value as Plain)[node.is] as string)) return wrongType();
    }

    if (typeof value === "object" && value !== null) {
      if (inside.has(value)) return report("INVALID_VALUE", path, "This object contains itself, so it can never be written out.", "A specification is plain data: refer to other parts of it by name.");
      inside.add(value);
      within(value, node, path, own, report);
      inside.delete(value);
      return;
    }
    within(value, node, path, own, report);
  };

  const checkName = (name: string, rule: NameRule, path: string, report: Report): void => {
    const { pattern, takes } = NAME_RULES[rule];
    if (pattern.test(name)) return;
    const better = tidy(name, rule);
    report("INVALID_NAME", path, `${JSON.stringify(name)} cannot be used as a name: ${takes}.`, `${better !== undefined ? `Call it "${better}", and w` : "W"}rite what people are to read, with spaces and letters such as æ, ø and å, in its label.`);
  };

  const within = (value: unknown, node: ShapeNode, path: string, code: string | undefined, report: Report): void => {
    switch (node.type) {
      case "data":
        plainData(value, path, report);
        return;
      case "boolean":
        return;
      case "number":
        if (!Number.isFinite(value)) report("INVALID_VALUE", path, `${String(value)} is not a number that can be written down.`);
        return;
      case "string": {
        const written = value as string;
        if (node.filled === true && written.trim() === "") report("INVALID_VALUE", path, "This must not be empty.");
        else if (node.name !== undefined) checkName(written, node.name, path, report);
        else if (node.pattern?.test(written) === false) report("INVALID_VALUE", path, `${shown(written)} stands where ${node.what ?? "something else"} belongs.`, node.advice?.(written) ?? (node.example !== undefined ? `Write it like this: ${node.example}` : undefined));
        return;
      }
      case "text": {
        const entries = typeof value === "string" ? [["", value] as const] : Object.entries(value as Plain);
        if (entries.length === 0) report("INVALID_VALUE", path, "This text is empty: it is given in no language.", `Write it like this: ${text.example}`);
        for (const [locale, written] of entries) {
          const place = locale === "" ? path : under(path, locale);
          if (typeof written !== "string") report("WRONG_TYPE", place, `${shown(written)} stands where a text belongs.`);
          else if (written.trim() === "") report("INVALID_VALUE", place, "This text is empty.", "Write the text, or leave the property out if it is optional.");
        }
        if (typeof value !== "string") texts.push({ path, value: value as Readonly<Record<string, string>> });
        return;
      }
      case "oneOf": {
        if (node.values.includes(value as string)) return;
        const known = node.values.map(String);
        const hint = node.advice?.(value) ?? suggestion(String(value), known, node.guesses);
        report("INVALID_VALUE", path, `${shown(value)} is not ${known.length === 1 ? `the value expected here, ${quoteAll(node.values)}` : `one of ${quoteAll(node.values)}`}.`, hint);
        return;
      }
      case "list": {
        const items = value as readonly unknown[];
        if (items.length < node.min) report("INVALID_VALUE", path, `This list ${items.length === 0 ? "is empty" : `has ${items.length}`}; it needs at least ${node.min === 1 ? "one" : node.min}.`, node.advice?.(value) ?? (node.example !== undefined ? `Write it like this: ${node.example}` : undefined));
        // By index: an empty slot in a list is a mistake too, and `forEach` would pass over it.
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          const name = node.by !== undefined && isObject(item) ? item[node.by] : undefined;
          visit(item, node.item, typeof name === "string" && NAME_RULES.identifier.pattern.test(name) ? under(path, name) : `${path}[${i}]`, code);
        }
        return;
      }
      case "record":
        for (const [name, item] of Object.entries(value as Plain)) {
          if (node.names !== undefined) checkName(name, node.names, under(path, name), report);
          visit(item, node.of, under(path, name), code);
        }
        return;
      case "object":
        properties(value as Plain, node, path, code, report);
        return;
      case "variants": {
        const given = value as Plain;
        const names = Object.keys(node.of);
        const which = given[node.on];
        const what = (node.what ?? "one of these").replace(/^an? /, "");
        if (which === undefined) {
          report("MISSING_PROPERTY", under(path, node.on), `"${node.on}" is missing: it says which ${what} this is.`, node.advice?.(value) ?? `One of ${quoteAll(names)}.`);
        } else if (typeof which !== "string" || !Object.hasOwn(node.of, which)) {
          const hint = typeof which === "string" ? suggestion(which, names, node.guesses) : undefined;
          report(typeof which === "string" ? "INVALID_VALUE" : "WRONG_TYPE", under(path, node.on), `${shown(which)} is not a ${node.on} of ${what}. It is one of ${quoteAll(names)}.`, hint);
        } else {
          properties(given, node.of[which] as ObjectNode, path, code, report, node.on);
        }
        return;
      }
      case "choice": {
        const options = node.of.map((option) => (option.type === "lazy" ? option.get() : option)).filter((option) => admits(option, value));
        const [first] = options;
        const common = (option: ShapeNode): number => (option.type !== "object" ? 0 : Object.keys(value as Plain).filter((key) => Object.hasOwn(option.required, key) || Object.hasOwn(option.optional, key)).length);
        const best = options.length > 1 ? options.reduce((a, b) => (common(b) > common(a) ? b : a)) : first;
        if (best !== undefined) within(value, best, path, best.code ?? code, report);
        return;
      }
      case "lazy":
        return;
    }
  };

  /** `told` is the property that chose this shape; it has been checked already. */
  const properties = (given: Plain, node: ObjectNode, path: string, code: string | undefined, report: Report, told?: string): void => {
    const known = [...Object.keys(node.required), ...Object.keys(node.optional)];
    const keys = Object.keys(given).filter((key) => key !== told && given[key] !== undefined);
    // A string or a list taken apart by a spread leaves its parts under numbers.
    if (keys.some((key) => /^\d+$/.test(key))) {
      report("WRONG_TYPE", path, "What was given here is a text or a list, where an object with named properties belongs.", node.example !== undefined ? `Write it like this: ${node.example}` : undefined);
      return;
    }
    for (const [key, property] of Object.entries(node.required)) {
      if (given[key] !== undefined) visit(given[key], property, under(path, key), code);
      else report("MISSING_PROPERTY", under(path, key), `"${key}" is missing${node.what !== undefined ? `; ${node.what} must have it` : ""}.`, property.example !== undefined ? `For example ${key}: ${property.example}` : property.type === "oneOf" ? `One of ${quoteAll(property.values)}.` : property.advice?.(undefined));
    }
    for (const key of keys) {
      if (Object.hasOwn(node.optional, key)) visit(given[key], node.optional[key] as ShapeNode, under(path, key), code);
      else if (!Object.hasOwn(node.required, key)) {
        const related = node.related?.(given);
        const hint = suggestion(key, [...known, ...(related?.names ?? [])], { ...node.guesses, ...related?.guesses }) ?? `It takes ${[...known, ...(related?.names ?? [])].join(", ")}.`;
        report("UNKNOWN_PROPERTY", under(path, key), `"${key}" is not a property of ${node.what ?? "this"}, and would be ignored.`, hint);
      }
    }
    if (node.some !== undefined && !node.some.some((key) => given[key] !== undefined)) {
      report("MISSING_PROPERTY", path, `At least one of ${quoteAll(node.some)} must be given; without them this says nothing.`, node.example !== undefined ? `Write it like this: ${node.example}` : undefined);
    }
  };

  /** Data may hold anything that survives being written as JSON. */
  const plainData = (value: unknown, path: string, report: Report): void => {
    if (typeof value === "object" && value !== null) {
      if (!Array.isArray(value) && !isObject(value)) return report("WRONG_TYPE", path, `${shown(value)} is not plain data.`, value instanceof Date ? "Write a moment as text: \"2026-01-31T12:00:00Z\"." : undefined);
      for (const [key, item] of Object.entries(value)) {
        const place = Array.isArray(value) ? `${path}[${key}]` : under(path, key);
        if (inside.has(item)) report("INVALID_VALUE", place, "This object contains itself, so it can never be written out.");
        else if (typeof item !== "object" || item === null) plainData(item, place, report);
        else {
          inside.add(item);
          plainData(item, place, report);
          inside.delete(item);
        }
      }
    } else if (value !== null && value !== undefined && !["string", "number", "boolean"].includes(typeof value)) {
      report("WRONG_TYPE", path, `${shown(value)} is not plain data.`);
    }
  };

  visit(root, shape, at, undefined);
  return { diagnostics, texts };
}

const NOUNS: Readonly<Record<ShapeNode["type"], string>> = {
  data: "plain data",
  boolean: "true or false",
  number: "a number",
  string: "a text",
  text: "a text",
  oneOf: "one of a few values",
  list: "a list",
  record: "an object keyed by name",
  object: "an object",
  variants: "an object",
  choice: "something else",
  lazy: "something else",
};

/** The name somebody probably meant, when it can be told. */
function tidy(name: string, rule: NameRule): string | undefined {
  const plain = name
    .replace(/[æÆ]/g, (c) => (c === "æ" ? "ae" : "Ae"))
    .replace(/[øØ]/g, (c) => (c === "ø" ? "o" : "O"))
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  const joined = plain
    .split(/[^A-Za-z0-9_]+/)
    .filter((word) => word !== "")
    .map((word, i) => (i === 0 ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join("");
  return NAME_RULES[rule].pattern.test(joined) ? joined : undefined;
}
