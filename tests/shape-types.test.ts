import assert from "node:assert/strict";
import { it } from "node:test";
import { boolean, list, number, object, oneOf, record, string, variants, type Shape } from "../examples/toolkit/core/shape.ts";

/**
 * The shapes cannot drift from the types they describe.
 *
 * What matters here is that this file type checks: each line below a
 * `@ts-expect-error` is a way for the two to disagree. Were one of them let
 * through, the type check would complain that the error it expects is not there.
 */

interface Thing {
  readonly name: string;
  readonly size?: number;
  readonly tone?: "calm" | "loud";
}
type Part = { readonly kind: "a"; readonly x: number } | { readonly kind: "b"; readonly y?: boolean };

const tone = oneOf(["calm", "loud"]);

it("a shape that agrees with its type is accepted", () => {
  const thing: Shape<Thing> = object<Thing>({ name: string() }, { size: number, tone });
  const things: Shape<readonly Thing[]> = list(thing);
  const byName: Shape<Readonly<Record<string, Thing>>> = record(thing);
  const part = variants<Part, "kind">("kind", { a: object({ x: number }, {}), b: object({}, { y: boolean }) });
  assert.ok(things && byName && part);
});

it("a property only the type has", () => {
  // @ts-expect-error tone is missing from the shape
  object<Thing>({ name: string() }, { size: number });
  // @ts-expect-error name is missing from the shape
  object<Thing>({}, { size: number, tone });
});

it("a property only the shape has", () => {
  // @ts-expect-error the type has no color
  object<Thing>({ name: string() }, { size: number, tone, color: string() });
  // @ts-expect-error size is optional, not required
  object<Thing>({ name: string(), size: number }, { tone });
});

it("a property of another type", () => {
  // @ts-expect-error size is a number
  object<Thing>({ name: string() }, { size: string(), tone });
  // @ts-expect-error a list of numbers is not a number
  object<Thing>({ name: string() }, { size: list(number), tone });
});

it("a closed set with a value too few, a value too many, or left open", () => {
  // @ts-expect-error "loud" is missing
  object<Thing>({ name: string() }, { size: number, tone: oneOf(["calm"]) });
  // @ts-expect-error "furious" is not one of the type's values
  object<Thing>({ name: string() }, { size: number, tone: oneOf(["calm", "loud", "furious"]) });
  // @ts-expect-error any string is not one of two
  object<Thing>({ name: string() }, { size: number, tone: string() });
});

it("a variant only one of them has", () => {
  // @ts-expect-error "b" is missing
  variants<Part, "kind">("kind", { a: object({ x: number }, {}) });
  // @ts-expect-error the type has no "c"
  variants<Part, "kind">("kind", { a: object({ x: number }, {}), b: object({}, { y: boolean }), c: object({}, {}) });
  // @ts-expect-error x belongs to "a"
  variants<Part, "kind">("kind", { a: object({}, {}), b: object({}, { y: boolean }) });
});
