import type { AggregateExpr, BinaryExpr, Expr, FieldRefExpr } from "../../toolkit/core/expr.ts";

/**
 * How many decimals a calculation has.
 *
 * SQLite adds and multiplies decimals as floating-point numbers, where 0.10 +
 * 0.20 is a hair more than 0.30. The result is right again once it is rounded
 * to the decimals it can have, and those follow from the specification: a sum
 * has as many as the longest of its terms, a product as many as its factors
 * together. The CHECK constraints and the rules of the Go application both ask
 * here, so that they cannot come to different answers.
 *
 * A division often has no end, as a third has none. Its result is right to the
 * 15 digits a floating-point number is sure to hold, and is rounded to those,
 * and to ten decimals, before it is compared.
 */

/** SQLite rounds to at most this many. */
const MOST = 30;
/** The decimals that count of a result without an end. */
const ENDLESS = 10;

export interface Places {
  readonly places: number;
  /** Whether it is worked out, and can be a hair off. What is only read or written is exact. */
  readonly calculated: boolean;
  /** Whether a division in it may go on for ever, so that `places` is only how many of them count. */
  readonly endless?: true;
}

/** The decimals of a field, or of the field an aggregate measures: 0 for whole numbers, nothing for floats and what is no number. */
export type FieldPlaces = (x: FieldRefExpr<unknown> | AggregateExpr<unknown>) => number | undefined;

const literalPlaces = (value: unknown): number | undefined => {
  if (value === null) return 0;
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const match = /^-?\d+(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  return match === null ? undefined : Math.max(0, (match[1] ?? "").length - Number(match[2] ?? 0));
};

/** How many more decimals dividing by a number gives: 1 for 2, 2 for 100, none for 0.25. Undefined when it may go on for ever, as with 3. */
function endsAfter(divisor: Expr<unknown>): number | undefined {
  const places = divisor.kind === "literal" ? literalPlaces(divisor.value) : undefined;
  if (divisor.kind !== "literal" || places === undefined) return undefined;
  let rest = Math.abs(Math.round(Number(divisor.value) * 10 ** places));
  if (rest === 0 || !Number.isSafeInteger(rest)) return undefined;
  let [twos, fives] = [0, 0];
  for (; rest % 2 === 0; rest /= 2) twos++;
  for (; rest % 5 === 0; rest /= 5) fives++;
  return rest === 1 ? Math.max(twos, fives) - places : undefined;
}

/** The decimals of an expression; undefined when there is no saying, as for a float. */
export function placesOf(x: Expr<unknown>, field: FieldPlaces): Places | undefined {
  const known = (places: number | undefined, calculated = false): Places | undefined => (places === undefined ? undefined : { places, calculated });
  const endless = (parts: readonly Places[]): { readonly endless?: true } => (parts.some((one) => one.endless === true) ? { endless: true } : {});
  const longest = (all: readonly Expr<unknown>[], calculated: boolean): Places | undefined => {
    const found = all.map((one) => placesOf(one, field));
    if (!found.every((one) => one !== undefined)) return undefined;
    return { places: Math.max(0, ...found.map((one) => one.places)), calculated: calculated || found.some((one) => one.calculated), ...endless(found) };
  };
  switch (x.kind) {
    case "literal":
      return known(literalPlaces(x.value));
    case "field":
      return known(field(x));
    case "unary":
      if (x.op === "neg" || x.op === "abs") return placesOf(x.operand, field);
      return x.op === "length" || x.op === "moneyAmount" ? known(0) : undefined;
    case "binary": {
      if (x.op === "add" || x.op === "sub") return longest([x.left, x.right], true);
      if (x.op !== "mul" && x.op !== "div") return undefined;
      const [left, right] = [placesOf(x.left, field), placesOf(x.right, field)];
      if (left === undefined || right === undefined) return undefined;
      if (x.op === "mul") return { places: left.places + right.places, calculated: true, ...endless([left, right]) };
      const more = endsAfter(x.right);
      // At least one, so that what comes out whole is rounded too: 0.3 / 0.1 is a hair less than 3.
      return more === undefined || left.endless === true ? { places: ENDLESS, calculated: true, endless: true } : { places: Math.max(1, left.places + more), calculated: true };
    }
    case "if":
      return longest([x.then, x.else], false);
    case "coalesce":
      return longest(x.values, false);
    case "aggregate":
      if (x.op === "count") return known(0);
      return x.op === "sum" || x.op === "min" || x.op === "max" ? known(field(x), x.op === "sum") : undefined;
    default:
      return undefined;
  }
}

/**
 * Takes away what floating point left behind in a result without an end.
 * ROUND alone does it for small numbers only: a million has fewer decimals to
 * spare than a tenth. `printf` writes an empty value as 0, which is why it is asked for first.
 */
const settled = (sql: string): string => `CASE WHEN (${sql}) IS NOT NULL THEN ROUND(printf('%.15g', ${sql}), ${ENDLESS}) END`;

/** How to round values before they are compared, when that is needed: one of them is calculated, and has decimals. */
export function comparedAs(values: readonly Expr<unknown>[], field: FieldPlaces): ((x: Expr<unknown>, sql: string) => string) | undefined {
  const all = values.map((x) => placesOf(x, field));
  if (!all.every((one) => one !== undefined) || !all.some((one) => one.calculated)) return undefined;
  // A short number that is written out has nothing to take away.
  if (all.some((one) => one.endless === true)) return (x, sql) => (x.kind === "literal" && String(x.value).length <= ENDLESS ? sql : settled(sql));
  const places = Math.max(...all.map((one) => one.places));
  return places === 0 ? undefined : (_, sql) => `ROUND(${sql}, ${Math.min(places, MOST)})`;
}

/**
 * What is calculated, rounded to `scale` decimals with a half going away from
 * zero. The half has to be seen first: 0.06 * 0.25 is a hair less than 0.015.
 * It is exact where the last decimal kept is a whole number.
 */
export function roundedTo(sql: string, found: Places | undefined, scale: number): string {
  if (found !== undefined && found.endless !== true && found.places <= scale) return `ROUND(${sql}, ${Math.min(found.places, MOST)})`;
  const units = scale === 0 ? `(${sql})` : `(${sql}) * 1e${scale}`;
  const more = found === undefined || found.endless === true ? undefined : found.places - scale;
  const seen = more === undefined || more > 6 ? settled(units) : `ROUND(${units}, ${more})`;
  return scale === 0 ? `ROUND(${seen})` : `ROUND(${seen}) / 1e${scale}`;
}

/**
 * A division with the fraction kept. SQLite divides whole numbers as whole
 * numbers, and keeps the decimal 3.00 as one. A sum or a product is rounded
 * first: what 1.00 - 0.80 is off by would grow with the division.
 */
export function divide(x: BinaryExpr<unknown>, field: FieldPlaces, operand: (side: Expr<unknown>) => string): string {
  const [left, right] = [x.left, x.right].map((side) => {
    const found = placesOf(side, field);
    const sql = operand(side);
    return found?.calculated === true && found.endless !== true && found.places > 0 ? `ROUND(${sql}, ${Math.min(found.places, MOST)})` : sql;
  }) as [string, string];
  return `${/^CAST\([^()]* AS REAL\)$/.test(left) ? left : `CAST(${left} AS REAL)`} / ${right}`;
}
