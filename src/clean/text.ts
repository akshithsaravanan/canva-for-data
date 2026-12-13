/** Makes removed spaces visible: at the ends, or two or more in a row. */
export function showSpaces(s: string): string {
  return s.replace(/^\s+|\s+$|\s{2,}/g, (m) => '␣'.repeat(m.length));
}

/**
 * Words people type for "no value": NA, N/A, null, "-", "?" and so on.
 * Spelled the way placeholders are written, so real values that happen to share the letters stay:
 * "Na" (sodium, a surname) and "Nan" (a name) are not placeholders, and "None" is a real answer
 * ("Allergies: None"), not a missing one.
 */
export const MISSING = /^\s*(NA|na|N\/A|n\/a|N\/a|#N\/A|#n\/a|null|NULL|Null|NaN|nan|NAN|nil|NIL|-|--|\?|missing|MISSING|Missing)\s*$/;

/** True for an empty cell, or one that only holds a word meaning "no value". */
export const isBlank = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && MISSING.test(v));
