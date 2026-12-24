/**
 * What Go's regular expressions lack.
 *
 * A pattern is written for JavaScript. Go reads nearly the same language, but
 * leaves out what cannot be matched in one pass over the text, and a few ways
 * of writing a character. The generated application must not start with a
 * pattern it cannot apply, so each difference is found here.
 */

const CATEGORIES = new Set(
  ("C Cc Cf Cn Co Cs L LC Ll Lm Lo Lt Lu M Mc Me Mn N Nd Nl No P Pc Pd Pe Pf Pi Po Ps S Sc Sk Sm So Z Zl Zp Zs Any ASCII Assigned " +
    "Letter Uppercase_Letter Lowercase_Letter Titlecase_Letter Modifier_Letter Other_Letter Mark Number Decimal_Number Punctuation Symbol Separator Space_Separator Other").split(" "),
);
/** The most times Go repeats something, repeats of repeats multiplied. */
const MOST_REPEATS = 1000;

/** Why Go cannot read a pattern that JavaScript can, or nothing when it can. */
export function unreadableInGo(pattern: string): string | undefined {
  /** For each open group, how many times what is in it is repeated already. */
  const groups: number[] = [1];
  /** The same for what was read last, which a repeat that follows is about. */
  let last = 1;
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const rest = pattern.slice(i);
    if (rest.startsWith("\\")) {
      const property = /^\\[pP]\{([^}]*)\}/.exec(rest);
      const next = rest[1] ?? "";
      if (property !== null) {
        if (!CATEGORIES.has(property[1] ?? "")) return `it names the characters \\p{${property[1] ?? ""}}, which Go does not know by that name`;
        i += property[0].length - 1;
      } else if (/[1-9]/.test(next) || (next === "k" && !inClass)) return `it refers back to an earlier group (\\${next})`;
      else if (next === "u" || next === "c") return `it writes a character as \\${next}, which Go does not read; write the character itself`;
      else if (next === "x" && !/^\\x[0-9a-fA-F]{2}/.test(rest)) return "it has \\x without two hexadecimal digits";
      else if (inClass && /[bB]/.test(next)) return `it has \\${next} inside brackets`;
      else if (/[A-Za-z]/.test(next) && !/[bBdDsSwWfnrtvx]/.test(next)) return `it has \\${next}, which means something else in Go, or nothing`;
      else i += 1;
      last = 1;
      continue;
    }
    if (inClass) {
      if (rest.startsWith("]")) inClass = false;
      continue;
    }
    if (rest.startsWith("[")) {
      if (/^\[\^?\]/.test(rest)) return "it has empty brackets";
      inClass = true;
      last = 1;
      continue;
    }
    if (/^\(\?<?[=!]/.test(rest)) return `it looks ${rest[2] === "<" ? "back" : "ahead"} without matching (${/^\(\?<?[=!]/.exec(rest)?.[0] ?? ""})`;
    if (rest.startsWith("(")) {
      groups.push(1);
      last = 1;
      continue;
    }
    if (rest.startsWith(")")) {
      last = groups.pop() ?? 1;
      groups[groups.length - 1] = Math.max(groups.at(-1) ?? 1, last);
      continue;
    }
    const repeat = /^\{(\d+)(?:,(\d*))?\}/.exec(rest);
    if (repeat !== null) {
      const times = last * Math.max(1, Number(repeat[1]), Number(repeat[2] ?? 0));
      if (times > MOST_REPEATS) return `it repeats something ${times} times, and Go stops at ${MOST_REPEATS}`;
      groups[groups.length - 1] = Math.max(groups.at(-1) ?? 1, times);
      i += repeat[0].length - 1;
      continue;
    }
    if (!/^[*+?]/.test(rest)) last = 1;
  }
  return undefined;
}
