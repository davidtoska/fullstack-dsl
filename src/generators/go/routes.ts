/**
 * Addresses that Go's router (net/http.ServeMux) refuses to have together.
 *
 * It lets the more specific of two patterns answer. When both match some
 * address and neither is more specific than the other, it stops the program at
 * start: "/teams/{id}/edit" and "/teams/tickets/{id}" both match
 * "/teams/tickets/edit".
 */

export interface Pattern {
  /** With `{name}` for a part that can be anything. One that ends in "/" matches everything below it. */
  readonly path: string;
  readonly methods: readonly ("GET" | "POST")[];
}

/** What the generated application registers besides the pages of the specification (runtime/main.go). */
export const ownPatterns = (base: string): readonly Pattern[] => [
  { path: "/static/", methods: ["GET"] },
  { path: `${base}/login`, methods: ["GET", "POST"] },
  { path: `${base}/logout`, methods: ["POST"] },
  { path: `${base}/signup`, methods: ["GET", "POST"] },
  { path: `${base}/settings/members`, methods: ["GET", "POST"] },
  { path: `${base}/settings/members/{id}`, methods: ["POST"] },
  { path: `${base}/settings/members/{id}/password`, methods: ["GET", "POST"] },
  { path: `${base}/settings/security`, methods: ["GET"] },
  { path: `${base}/settings/account`, methods: ["GET", "POST"] },
  { path: `${base}/_/{view}/{id}/transition/{action}`, methods: ["POST"] },
  { path: `${base}/_/{view}/{id}/{verb}`, methods: ["POST"] },
];

const isPlaceholder = (part: string): boolean => part.startsWith("{");

/** An address both patterns match, when the router could not choose between them. */
export function conflict(a: Pattern, b: Pattern): string | undefined {
  if (!a.methods.some((method) => b.methods.includes(method))) return undefined;
  const [left, right] = [a.path.split("/").slice(1), b.path.split("/").slice(1)];
  let [leftWider, rightWider] = [false, false];
  const both: string[] = [];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const [l, r] = [left[i], right[i]];
    // An empty last part stands for everything below.
    const [leftAll, rightAll] = [l === "" && i === left.length - 1, r === "" && i === right.length - 1];
    if (leftAll || rightAll) {
      if (l === undefined || r === undefined) return undefined;
      leftWider ||= leftAll && !rightAll;
      rightWider ||= rightAll && !leftAll;
      both.push(...(leftAll ? right : left).slice(i).map((part) => (isPlaceholder(part) ? "x" : part)));
      break;
    }
    if (l === undefined || r === undefined) return undefined;
    if (l !== r && !isPlaceholder(l) && !isPlaceholder(r)) return undefined;
    leftWider ||= isPlaceholder(l) && !isPlaceholder(r);
    rightWider ||= isPlaceholder(r) && !isPlaceholder(l);
    both.push(!isPlaceholder(l) ? l : !isPlaceholder(r) ? r : "x");
  }
  return leftWider === rightWider ? `/${both.join("/")}` : undefined;
}
