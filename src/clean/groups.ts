import type { Work } from './pipeline';
import type { GroupColumnInfo, GroupSpec } from './types';

/*
 * Columns the user builds by grouping another column's values: pick a column, name some groups, put values in
 * them. Every value left out of a group (and every empty cell) gets the "everything else" label, so nothing is
 * silently blank. Made after cleaning, from the cleaned values, and placed right after its source column like any
 * other column, so the table, filters, charts, the AI and the download all see it.
 */

/** How values are matched: "DEN" and DEN, or 1992 and "1992", are the same value. */
const keyOf = (v: string | number) => String(v).trim();

export function applyGroups(w: Work, specs: GroupSpec[] = []): GroupColumnInfo[] {
  const out: GroupColumnInfo[] = [];
  for (const spec of specs) {
    const source = w.cols.find((c) => c.name === spec.source && !c.hiddenBy);
    if (!source) {
      out.push({ ...spec, missing: true, otherRows: 0 });
      continue;
    }
    const label = new Map<string, string>();
    for (const g of spec.groups) {
      const name = g.label.trim();
      if (!name) continue;
      for (const v of g.values) if (!label.has(keyOf(v))) label.set(keyOf(v), name);
    }
    const other = spec.other.trim() || 'Unknown';
    const name = freeName(w, spec.name.trim() || `${spec.source} group`);
    const key = Math.max(...w.cols.map((c) => c.key)) + 1;
    // Right after the column it came from, so it's on screen next to it.
    w.cols.splice(w.cols.indexOf(source) + 1, 0, { key, name, type: 'text', addedBy: `group:${spec.id}` });
    let otherRows = 0;
    for (const r of w.rows) {
      const v = r[source.key];
      const got = v === null ? undefined : label.get(keyOf(v));
      if (got === undefined) otherRows++;
      r[key] = got ?? other;
    }
    out.push({ ...spec, name, other, otherRows });
  }
  return out;
}

/** A name no other column has: "Region", then "Region (2)", "Region (3)"… */
function freeName(w: Work, wanted: string): string {
  const taken = new Set(w.cols.map((c) => c.name.toLowerCase()));
  if (!taken.has(wanted.toLowerCase())) return wanted;
  for (let i = 2; ; i++) if (!taken.has(`${wanted} (${i})`.toLowerCase())) return `${wanted} (${i})`;
}
