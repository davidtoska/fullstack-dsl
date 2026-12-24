import { warning, type Diagnostic } from "../core/diagnostics.ts";
import { camelCase, kebabCase, pascalCase } from "../core/naming.ts";
import { relocateDiagnostics, type AuthoringLayer } from "../core/origins.ts";
import type { ShapeReport } from "../core/shape.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";

/**
 * Validation pass for what people read: names and texts.
 *
 * Nothing here stops an application from working, so everything is a warning.
 * Names that would stop it are errors, and are found with the shape.
 */

const PASCAL = /^[A-Z][A-Za-z0-9]*$/;
const CAMEL = /^[a-z][A-Za-z0-9]*$/;
const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

export function checkStyle(spec: AppSpec, report: (diagnostic: Diagnostic) => void): void {
  const style = (name: string, path: string, wanted: RegExp, how: string, better: string): void => {
    if (!wanted.test(name)) report(warning("NAME_STYLE", path, `"${name}" is not written ${how}.`, wanted.test(better) ? `Call it "${better}".` : undefined));
  };

  const { id, version } = spec.app;
  style(id, "app.id", KEBAB, "as an id: small letters and digits, with words joined by -", kebabCase(id));
  if (!SEMVER.test(version)) {
    const [, major = "0", minor = "0", patch = "0"] = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version) ?? [];
    report(warning("VERSION_FORMAT", "app.version", `"${version}" is not a version of the form 1.2.3.`, `Write it "${/\d/.test(version) ? `${major}.${minor}.${patch}` : "0.1.0"}".`));
  }
  for (const [entityName, entity] of Object.entries(spec.entities)) {
    style(entityName, `entities.${entityName}`, PASCAL, "as the name of an entity: InvoiceLine", pascalCase(entityName));
    for (const fieldName of Object.keys(entity.fields)) style(fieldName, `entities.${entityName}.fields.${fieldName}`, CAMEL, "as the name of a field: dueDate", camelCase(fieldName));
  }
}

const SHOWN = 3;

/**
 * One warning per language that lacks texts, however many it lacks. A text
 * written as a plain string is the same in every language, and says so by being
 * written that way.
 */
export function checkTranslations(spec: AppSpec, texts: ShapeReport["texts"], layer: AuthoringLayer | undefined, report: (diagnostic: Diagnostic) => void): void {
  const { supportedLocales, defaultLocale, fallbackLocale } = spec.i18n;
  // In a system the server's texts are the same whichever client is compiled, and are counted apart from the client's own.
  const groups = layer?.renames === true ? [(path: string) => !path.startsWith("ui."), (path: string) => path.startsWith("ui.")] : [() => true];
  // The levels above show one text in several places: a label heads a list, a page and a menu.
  const seen = new Set<object>();
  const distinct = texts.filter(({ value }) => !seen.has(value) && seen.add(value));
  for (const locale of new Set([defaultLocale, ...supportedLocales])) {
    const missing = distinct.filter(({ value }) => !Object.hasOwn(value, locale) && (fallbackLocale === undefined || !Object.hasOwn(value, fallbackLocale))).map(({ path }) => path);
    groups.forEach((belongs, i) => {
      const paths = missing.filter(belongs);
      const [first] = paths;
      if (first === undefined) return;
      const authored = [...new Set(relocateDiagnostics(paths.map((path) => warning("", path, "")), layer).map(({ path }) => path))];
      const rest = authored.length - SHOWN;
      report(
        warning(
          "MISSING_TRANSLATION",
          i === 0 ? "i18n.supportedLocales" : "ui",
          `${authored.length === 1 ? "One text is" : `${authored.length} texts are`} not given in "${locale}"${locale === defaultLocale ? ", the default language" : ""}: ${authored.slice(0, SHOWN).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}.`,
          `Until they are, people who read "${locale}" get them in another language. Add ${locale}: "..." to each, or take "${locale}" out of the supported languages.`,
        ),
      );
    });
  }
}
