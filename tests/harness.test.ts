import assert from "node:assert/strict";
import { test } from "node:test";
import { formValues, isDisabled, shownValue, type Page } from "../examples/apps/helpdesk/harness.ts";

/**
 * The tests of the generated application drive it with a browser of our own.
 * Where it is kinder than a real one, it hides what people lose. What is
 * expected here is what the HTML standard says, control by control.
 */

const page = (html: string): Page => ({ status: 200, path: "/a", html });
const form = (html: string) => formValues(page(`<form method="post" action="/a">${html}</form>`));

test("an input shows nothing for what it cannot show", () => {
  const cases: [string, string, string][] = [
    ["datetime-local", "2026-05-01T10:00:30Z", ""],
    ["datetime-local", "2026-05-01T10:00:30.000Z", ""],
    ["datetime-local", "2026-02-31T10:00", ""],
    ["datetime-local", "2026-05-01T10:00", "2026-05-01T10:00"],
    ["datetime-local", "2026-05-01 10:00:00.000", "2026-05-01T10:00"],
    ["datetime-local", "2026-05-01T10:00:30.500", "2026-05-01T10:00:30.5"],
    ["date", "2026-02-28", "2026-02-28"],
    ["date", "2026-02-31", ""],
    ["date", "01.02.2026", ""],
    ["time", "12:30:15", "12:30:15"],
    ["time", "12:30Z", ""],
    ["number", "12.50", "12.50"],
    ["number", "12,50", ""],
    ["number", "5.", ""],
    ["email", " a@b.example\n", "a@b.example"],
    ["text", " two\nlines ", " twolines "],
    ["hidden", "two\nlines", "two\nlines"],
  ];
  for (const [type, written, shown] of cases) assert.equal(shownValue(type, written), shown, `${type} ${written}`);
  assert.throws(() => shownValue("color", "#fff"), /does not know/);
});

test("a form sends what a browser would", () => {
  assert.deepEqual(form(`<textarea name="a">\n\none\ntwo</textarea><textarea name="b">one</textarea><textarea name="c" disabled>x</textarea>`), { a: "\r\none\r\ntwo", b: "one" });
  assert.deepEqual(form(`<input type="checkbox" name="a" checked><input type="checkbox" name="b" value="1"><input type="radio" name="c" value="1"><input type="radio" name="c" value="2" checked>`), { a: "on", c: "2" });
  assert.deepEqual(form(`<select name="a"><option value="">None</option><option value="1" selected>One</option></select><select name="b"><option disabled>No</option><option> Yes </option></select><select name="c"></select>`), { a: "1", b: "Yes" });
  assert.deepEqual(form(`<input name="a" value="&#34;x&#34;" placeholder="not disabled or checked"><input value="nameless"><button name="b">Go</button><input type="submit" name="c" value="Go">`), { a: '"x"' });
  assert.equal(isDisabled(page(`<input name="a" placeholder="not disabled">`), "a"), false);
  assert.equal(isDisabled(page(`<input name="a" disabled>`), "a"), true);
});

test("a form has the controls that name it, and not those of another", () => {
  const html = `<select form="m" name="role"><option value="x" selected>X</option></select><form id="m" action="/a"><input type="hidden" name="v" value="1"><input form="n" name="other"></form><form action="/a"><input name="second"></form>`;
  assert.deepEqual(formValues(page(html)), { role: "x", v: "1" });
});
