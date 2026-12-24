/**
 * Identifier casing helpers shared by the compiler and target generators.
 *
 * Specifications name things once (`InvoiceLine`, `customerId`, `recordPayment`).
 * Every target projects those names into its own convention (`invoice_lines`,
 * `customer_id`, `/api/record-payment`), so the word-splitting rules live here
 * and stay identical across generators.
 */

/** Splits an identifier into lowercase words (`InvoiceLineID` -> `invoice`, `line`, `id`). */
export function splitWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w.length > 0)
    .map((w) => w.toLowerCase());
}

export function snakeCase(name: string): string {
  return splitWords(name).join("_");
}

export function kebabCase(name: string): string {
  return splitWords(name).join("-");
}

export function pascalCase(name: string): string {
  return splitWords(name)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");
}

export function camelCase(name: string): string {
  const pascal = pascalCase(name);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

/**
 * Naive English pluralization of the last word of a snake_case identifier.
 * Good enough for default table names; generators accept explicit overrides.
 */
export function pluralize(word: string): string {
  if (/(s|x|z|ch|sh)$/.test(word)) {
    return `${word}es`;
  }
  if (/[^aeiou]y$/.test(word)) {
    return `${word.slice(0, -1)}ies`;
  }
  return `${word}s`;
}

/** What a map holds under a name the author wrote. A plain lookup would also find `toString` and `constructor`, which every object has. */
export function own<T>(map: Readonly<Record<string, T>> | undefined, name: string): T | undefined {
  return map !== undefined && Object.hasOwn(map, name) ? map[name] : undefined;
}

/** Whether something can be the path of a page: it starts with one "/", and holds no spaces, "//", "?" or "#". */
export const isAddress = (path: string): boolean => /^\/(?!\/)[^\s?#]*$/.test(path) && !path.includes("//");

/** Closest candidate by edit distance, used for "did you mean" diagnostics hints. */
export function closestMatch(needle: string, candidates: Iterable<string>): string | undefined {
  if (typeof needle !== "string") return undefined;
  let best: string | undefined;
  let bestDistance = Math.max(2, Math.floor(needle.length / 3)) + 1;
  for (const candidate of candidates) {
    const distance = editDistance(needle.toLowerCase(), candidate.toLowerCase());
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}
