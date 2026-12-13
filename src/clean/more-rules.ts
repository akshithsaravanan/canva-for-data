import type { Cell, Column, Example } from './types';
import { fmt, isCategory, listWords, markTouched, MAX_EXAMPLES, record, visible, type FixDef, type Work } from './pipeline';

/**
 * Cleaning rules for the messes that HR, sales and survey exports tend to have:
 * symbols in numbers, codes stored as numbers, dates written as text, two facts
 * joined in one column, yes/no written several ways, and repeated IDs.
 * Like every rule, they look at values, never at a particular column name.
 */

const nextKey = (w: Work) => Math.max(...w.cols.map((c) => c.key)) + 1;

/**
 * Do at least `share` of the first few thousand text values pass `test`? A cheap first look, so rules that
 * need nearly every value to fit skip a column of a million rows after reading a few thousand.
 */
export function mostFit(w: Work, c: Column, test: (v: string) => boolean, share = 0.9, sample = 3000): boolean {
  let filled = 0;
  let fits = 0;
  for (const r of w.rows) {
    const v = r[c.key];
    if (typeof v !== 'string') continue;
    filled++;
    if (test(v)) fits++;
    if (filled >= sample) break;
  }
  return filled > 0 && fits / filled >= share;
}

/** Adds a column right after `after`, so related columns sit together. */
function insertColumn(w: Work, after: Column, col: Column) {
  const at = w.cols.indexOf(after);
  w.cols.splice(at + 1, 0, col);
}

/* ------------------------------------------------- numbers with symbols */

// A sign, a currency symbol, the number, a percent sign; or the whole thing in brackets, the accountant's way of
// writing a minus: "(1,234)". Commas only in thousands groups ("1,234,567", or "12,34,567" Indian style), so
// "1,5" (a decimal comma) is never read as fifteen.
const GROUPED = String.raw`\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3}|\d+`;
const WITH_SYMBOLS = new RegExp(String.raw`^\s*([-+]?)\s*([$€£¥])?\s*([-+]?)\s*(${GROUPED})(\.\d+)?\s*(%)?\s*$`);
const IN_BRACKETS = /^\s*\(\s*(.*?)\s*\)\s*$/;

/** Reads "$1,234.50", "-$5", "$-5", "45%" or "(1,234)". Null when it isn't a number written with symbols. */
function readSymbols(v: string): { plain: string; symbol: string; percent: boolean } | null {
  const br = IN_BRACKETS.exec(v);
  const m = WITH_SYMBOLS.exec(br ? br[1] : v);
  if (!m) return null;
  const minus = (m[1] === '-') !== (m[3] === '-') || !!br;
  if (br && (m[1] || m[3])) return null; // "(-5)": unclear
  const hasSymbol = !!(m[2] || m[6] || m[4].includes(',') || br);
  if (!hasSymbol) return { plain: '', symbol: '', percent: false };
  return { plain: `${minus ? '-' : ''}${m[4].replace(/,/g, '')}${m[5] ?? ''}`, symbol: m[2] ?? '', percent: !!m[6] };
}

export const numbersWithSymbols = (file: string): FixDef => ({
  id: `${file}:number-symbols`,
  kind: 'cells',
  run(w, apply) {
    const ids = new Set<number>();
    const examples: Example[] = [];
    const cols = new Set<string>();
    const percentCols: string[] = [];
    let n = 0;
    for (const c of visible(w)) {
      if (c.type !== 'text') continue;
      if (!mostFit(w, c, (v) => !!readSymbols(v))) continue;
      let filled = 0;
      let fits = 0;
      let withSymbol = 0;
      let percent = 0;
      let fractions = 0;
      const currencies = new Set<string>();
      for (const r of w.rows) {
        const v = r[c.key];
        if (v === null) continue;
        filled++;
        const got = typeof v === 'string' ? readSymbols(v) : { plain: '', symbol: '', percent: false };
        if (got) {
          fits++;
          if (got.plain) withSymbol++;
          if (got.symbol) currencies.add(got.symbol);
          if (got.percent) percent++;
          const x = Number(v);
          if (!got.plain && x !== 0 && Math.abs(x) < 1) fractions++;
        }
      }
      if (filled < 2 || fits / filled < 0.95 || withSymbol === 0) continue;
      // "$5" and "€5" in one column are different money: taking the symbols off would add them up as one.
      if (currencies.size > 1) continue;
      // "45%" next to "0.45" is the same share written two ways; keeping just the numbers would make 45 and 0.45.
      if (percent > 0 && fractions > 0) continue;
      if (percent > 0) percentCols.push(c.name);
      for (let i = 0; i < w.rows.length; i++) {
        const v = w.rows[i][c.key];
        if (typeof v !== 'string') continue;
        const got = readSymbols(v);
        if (!got || !got.plain) continue;
        n++;
        ids.add(w.ids[i]);
        cols.add(c.name);
        if (examples.length < MAX_EXAMPLES) examples.push({ column: c.name, before: v, after: got.plain });
        if (apply) record(w, i, c.key, got.plain, this.id);
      }
    }
    if (n === 0) return null;
    markTouched(w, this.id, ids);
    return {
      title: 'Symbols taken out of numbers',
      headline: `${fmt(n)} numbers in ${listWords([...cols])} were written with symbols or commas, like "${examples[0].before}". We kept just the number, "${examples[0].after}".`,
      why: 'A number written with "$" or "%" is read as text, so it can’t be added up or averaged.',
      detail: percentCols.length
        ? `${listWords(percentCols)} ${percentCols.length === 1 ? 'is' : 'are'} still in percent: 45 means 45%.`
        : undefined,
      count: n,
      columns: [...cols],
      examples,
    };
  },
});

/* ------------------------------------------------------ broken characters */

/** "�" is what's left when text was saved in one format and opened in another. It carries no meaning. */
export const brokenCharacters = (file: string): FixDef => ({
  id: `${file}:broken-characters`,
  kind: 'cells',
  run(w, apply) {
    const ids = new Set<number>();
    const examples: Example[] = [];
    const cols = new Set<string>();
    let n = 0;
    for (const c of visible(w)) {
      for (let i = 0; i < w.rows.length; i++) {
        const v = w.rows[i][c.key];
        if (typeof v !== 'string' || !v.includes('�')) continue;
        const fixed = v.replace(/�+/g, '').replace(/ {2,}/g, ' ').trim();
        n++;
        ids.add(w.ids[i]);
        cols.add(c.name);
        if (examples.length < MAX_EXAMPLES && v.length <= 80) examples.push({ column: c.name, before: v, after: fixed || '(empty)' });
        if (apply) record(w, i, c.key, fixed === '' ? null : fixed, this.id);
      }
    }
    if (n === 0) return null;
    markTouched(w, this.id, ids);
    const ex = examples[0];
    return {
      title: 'Broken characters removed',
      headline: `${fmt(n)} values in ${listWords([...cols])} had broken characters (�) in them${ex ? `, like "${ex.before}"` : ''}. We took them out${ex ? `, so it reads "${ex.after}"` : ''}.`,
      why: 'These marks appear when a file is saved in one text format and opened in another. They hide real letters and split one name into several.',
      count: n,
      columns: [...cols],
      examples,
    };
  },
});

/* ------------------------------------------------- numbers with a unit word */

const WITH_UNIT = /^\s*(-?\d+(?:\.\d+)?)\s*([A-Za-z]{2,}\.?)\s*$/;
// Words after a number that change its size or aren't units at all.
const NOT_UNITS = /^(st|nd|rd|th|am|pm|ad|bc|bn|mn|thousands?|millions?|billions?|trillions?|lakhs?|crores?)$/i;
const unitOf = (word: string) => word.toLowerCase().replace(/\.$/, '').replace(/(.{2,})s$/, '$1');

/** "1 star", "5 stars", "12 kg": the number is the value, the word is the unit. */
export const numbersWithUnits = (file: string): FixDef => ({
  id: `${file}:number-units`,
  kind: 'cells',
  run(w, apply) {
    const ids = new Set<number>();
    const examples: Example[] = [];
    const found: { col: string; unit: string }[] = [];
    let n = 0;
    for (const c of visible(w)) {
      if (c.type !== 'text') continue;
      const fit = (v: string) => {
        const m = WITH_UNIT.exec(v);
        return m && !NOT_UNITS.test(m[2].replace(/\.$/, '')) ? m : null;
      };
      if (!mostFit(w, c, (v) => !!fit(v))) continue;
      let filled = 0;
      const units = new Map<string, number>();
      const numbers = new Set<number>();
      for (const r of w.rows) {
        const v = r[c.key];
        if (v === null) continue;
        filled++;
        const m = typeof v === 'string' ? fit(v) : null;
        if (!m) continue;
        const u = unitOf(m[2]);
        units.set(u, (units.get(u) ?? 0) + 1);
        numbers.add(Number(m[1]));
      }
      const fits = [...units.values()].reduce((a, b) => a + b, 0);
      const [unit, top] = [...units.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
      // One unit for the whole column, and more than one number, or it's a label like "Grade A".
      if (filled < 2 || fits / filled < 0.9 || top / fits < 0.95 || numbers.size < 2) continue;
      found.push({ col: c.name, unit });
      for (let i = 0; i < w.rows.length; i++) {
        const v = w.rows[i][c.key];
        const m = typeof v === 'string' ? fit(v) : null;
        if (!m || unitOf(m[2]) !== unit) continue;
        const num = Number(m[1]);
        n++;
        ids.add(w.ids[i]);
        if (examples.length < MAX_EXAMPLES && !examples.some((e) => e.before === v)) examples.push({ column: c.name, before: String(v), after: String(num) });
        if (apply) record(w, i, c.key, num, this.id);
      }
    }
    if (n === 0) return null;
    markTouched(w, this.id, ids);
    const ex = examples[0];
    return {
      title: 'Units taken out of numbers',
      headline: `${fmt(n)} values in ${listWords(found.map((f) => f.col))} were a number with a word after it, like "${ex.before}". We kept just the number, ${ex.after}, so ${found.length === 1 ? 'it' : 'they'} can be averaged and charted.`,
      why: 'A number with a word after it is read as text, so it can’t be added up, averaged or sorted by size.',
      detail: `The ${found.length === 1 ? 'unit is' : 'units are'} ${listWords(found.map((f) => `"${f.unit}" in ${f.col}`))}.`,
      count: n,
      columns: found.map((f) => f.col),
      examples,
    };
  },
});

/* ------------------------------------------------- codes stored as numbers */

const CODE_NAME = /(^|[\s_])(id|code|phone|tel|telephone|mobile|zip|postcode|postal|number|no)$/i;

type CodeColumn = { col: Column; negative: boolean; minDigits: number; maxDigits: number };

/** Number columns that are really codes: unique whole numbers, named like an ID or all negative. */
function findCodes(w: Work): CodeColumn[] {
  const found: CodeColumn[] = [];
  for (const c of visible(w)) {
    if (c.type !== 'number') continue;
    if (!looksUniqueAtFirst(w, c, false)) continue;
    const seen = new Set<number>();
    let filled = 0;
    let allInt = true;
    let allNeg = true;
    let minDigits = Infinity;
    let maxDigits = 0;
    for (const r of w.rows) {
      const v = r[c.key];
      if (typeof v !== 'number') continue;
      filled++;
      seen.add(v);
      if (!Number.isInteger(v)) allInt = false;
      if (v >= 0) allNeg = false;
      const digits = String(Math.abs(v)).length;
      minDigits = Math.min(minDigits, digits);
      maxDigits = Math.max(maxDigits, digits);
    }
    if (filled < 20 || !allInt || seen.size / filled < 0.98 || maxDigits < 4) continue;
    // Unique whole numbers alone could be real amounts; a code-like name settles it. Without one, a minus sign on
    // every value only points to a code when every value is as long as a phone number: a column of losses or
    // refunds is all negative too, and is a real amount.
    if (!CODE_NAME.test(c.name) && !(allNeg && minDigits >= 7)) continue;
    found.push({ col: c, negative: allNeg, minDigits, maxDigits });
  }
  return found;
}

/**
 * For "Clean data: No": IDs are still read as labels, not amounts, so a chart never averages them.
 * Every value stays exactly as written (a minus sign included); only how the column is read changes.
 */
export function readCodesAsText(w: Work) {
  for (const f of findCodes(w)) {
    f.col.type = 'text';
    for (const r of w.rows) if (typeof r[f.col.key] === 'number') r[f.col.key] = String(r[f.col.key]);
  }
}

/** Phone numbers, IDs and zip codes look like numbers but must never be added up. */
export const codesAsNumbers = (file: string): FixDef => ({
  id: `${file}:codes`,
  kind: 'cells',
  run(w, apply) {
    const found = findCodes(w);
    if (found.length === 0) return null;

    const ids = new Set<number>();
    const examples: Example[] = [];
    let changed = 0;
    for (const f of found) {
      if (apply) f.col.type = 'text';
      for (let i = 0; i < w.rows.length; i++) {
        const v = w.rows[i][f.col.key];
        if (typeof v !== 'number') continue;
        const text = String(f.negative ? Math.abs(v) : v);
        if (f.negative) {
          changed++;
          ids.add(w.ids[i]);
          if (examples.length < MAX_EXAMPLES) examples.push({ column: f.col.name, before: String(v), after: text });
        }
        if (apply) {
          if (f.negative) record(w, i, f.col.key, text, this.id);
          else w.rows[i][f.col.key] = text;
        }
      }
    }
    markTouched(w, this.id, ids);
    const names = found.map((f) => f.col.name);
    const neg = found.filter((f) => f.negative).map((f) => f.col.name);
    // Uneven lengths only hint at lost digits in long codes like phone numbers; a counter (1, 2 … 33,396) is
    // naturally 1 to 5 digits long.
    const uneven = found.filter((f) => f.maxDigits - f.minDigits >= 2 && f.minDigits >= 5);
    return {
      title: 'Codes treated as text',
      headline: `${listWords(names)} ${names.length === 1 ? 'looks' : 'look'} like ${names.length === 1 ? 'a code' : 'codes'} (every value is different), not an amount. We treat ${names.length === 1 ? 'it' : 'them'} as text so ${names.length === 1 ? 'it is' : 'they are'} never added up or averaged.${neg.length ? ` Every value in ${listWords(neg)} started with a minus sign, which we took off.` : ''}`,
      why: 'Adding up phone numbers or IDs gives a number that means nothing.',
      detail: uneven.length
        ? `${listWords(uneven.map((f) => `${f.col.name} values are ${f.minDigits} to ${f.maxDigits} digits long`))}, so some may be missing digits.`
        : undefined,
      count: Math.max(changed, found.length),
      columns: names,
      examples,
    };
  },
});

/* ------------------------------------------------------------------ dates */

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
// The same separator both times ("2021-03-04", not "2021-03.04"). Times keep their seconds. A time with a time
// zone ("+02:00") isn't read: rewriting it would quietly move it to another zone.
const YMD = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?Z?)?$/;
// A two-digit year only after slashes ("3/4/21"): "1.2.10" is a version number and "1-2-20" a code, not dates.
const XYY = /^(\d{1,2})(?:([-.])(\d{1,2})\2(\d{4})|(\/)(\d{1,2})\/(\d{4}|\d{2}))(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
/** The parts of an XYY match: first number, second number, year, hour, minute, second. */
const xyy = (m: RegExpExecArray) => ({ a: m[1], b: m[3] ?? m[6], y: m[4] ?? m[7], hh: m[8], mm: m[9], ss: m[10] });
const MON_D_Y = /^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/;
const D_MON_Y = /^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{4})$/;

interface Parsed {
  y: number;
  m: number;
  d: number;
  hh?: number;
  mm?: number;
  ss?: number;
}
type Shape = 'ymd' | 'xy' | 'named';

function valid(p: Parsed) {
  if (p.m < 1 || p.m > 12 || p.d < 1) return false;
  return p.d <= new Date(Date.UTC(p.y, p.m, 0)).getUTCDate();
}

/** "Mar", "March" and "Sept" all name a month; "Summer" doesn't. */
function monthOf(word: string): number | undefined {
  const w = word.toLowerCase();
  const n = MONTHS[w] ?? MONTHS[w.slice(0, 3)];
  const full = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  return n !== undefined && (w.length <= 4 || full[n - 1].startsWith(w)) ? n : undefined;
}

const year2 = (y: string) => (y.length === 2 ? (Number(y) < 50 ? 2000 : 1900) + Number(y) : Number(y));

/** Reads one date. For "4/2/2021", `dayFirst` decides between 4 Feb and 2 Apr. */
function parseDate(s: string, dayFirst: boolean): { p: Parsed; shape: Shape } | null {
  let m = YMD.exec(s);
  if (m) {
    const p = { y: +m[1], m: +m[3], d: +m[4], hh: m[5] ? +m[5] : undefined, mm: m[6] ? +m[6] : undefined, ss: m[7] ? +m[7] : undefined };
    return valid(p) ? { p, shape: 'ymd' } : null;
  }
  m = XYY.exec(s);
  if (m) {
    const x = xyy(m);
    const [a, b] = [+x.a, +x.b];
    const p = { y: year2(x.y), m: dayFirst ? b : a, d: dayFirst ? a : b, hh: x.hh ? +x.hh : undefined, mm: x.mm ? +x.mm : undefined, ss: x.ss ? +x.ss : undefined };
    return valid(p) ? { p, shape: 'xy' } : null;
  }
  m = MON_D_Y.exec(s);
  if (m && monthOf(m[1])) {
    const p = { y: +m[3], m: monthOf(m[1])!, d: +m[2] };
    return valid(p) ? { p, shape: 'named' } : null;
  }
  m = D_MON_Y.exec(s);
  if (m && monthOf(m[2])) {
    const p = { y: +m[3], m: monthOf(m[2])!, d: +m[1] };
    return valid(p) ? { p, shape: 'named' } : null;
  }
  return null;
}

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (p: Parsed, withTime: boolean, withSeconds: boolean) =>
  `${p.y}-${pad(p.m)}-${pad(p.d)}${withTime && p.hh !== undefined ? ` ${pad(p.hh)}:${pad(p.mm ?? 0)}${withSeconds ? `:${pad(p.ss ?? 0)}` : ''}` : ''}`;

export const datesAsText = (file: string): FixDef => ({
  id: `${file}:dates`,
  kind: 'cells',
  run(w, apply) {
    const ids = new Set<number>();
    const examples: Example[] = [];
    const notes: string[] = [];
    const done: { col: Column; shapes: Set<Shape>; assumed: boolean }[] = [];
    let n = 0;

    for (const c of visible(w)) {
      if (c.type !== 'text') continue;
      // A quick look first: most columns hold no dates, and a million rows needn't all be read to see that.
      if (!mostFit(w, c, (v) => !!parseDate(v.trim(), false) || !!parseDate(v.trim(), true), 0.85)) continue;
      // Decide day-first or month-first for the whole column, from values that can only be read one way.
      let filled = 0;
      let firstOver12 = false;
      let secondOver12 = false;
      for (const r of w.rows) {
        const v = r[c.key];
        if (typeof v !== 'string') continue;
        filled++;
        const m = XYY.exec(v.trim());
        if (m) {
          const x = xyy(m);
          if (+x.a > 12) firstOver12 = true;
          if (+x.b > 12) secondOver12 = true;
        }
      }
      if (filled < 2 || (firstOver12 && secondOver12)) continue;
      const dayFirst = firstOver12;
      let ok = 0;
      let withTime = false;
      let withSeconds = false;
      for (const r of w.rows) {
        const v = r[c.key];
        if (typeof v !== 'string') continue;
        const got = parseDate(v.trim(), dayFirst);
        if (got) {
          ok++;
          if (got.p.hh !== undefined && (got.p.hh !== 0 || (got.p.mm ?? 0) !== 0 || (got.p.ss ?? 0) !== 0)) withTime = true;
          if ((got.p.ss ?? 0) !== 0) withSeconds = true;
        }
      }
      if (ok / filled < 0.9) continue;

      const shapes = new Set<Shape>();
      let unread = 0;
      for (let i = 0; i < w.rows.length; i++) {
        const v = w.rows[i][c.key];
        if (typeof v !== 'string') continue;
        const got = parseDate(v.trim(), dayFirst);
        if (!got) {
          unread++;
          continue;
        }
        shapes.add(got.shape);
        const out = iso(got.p, withTime, withSeconds);
        if (out === v) continue;
        n++;
        ids.add(w.ids[i]);
        if (examples.length < MAX_EXAMPLES && !examples.some((e) => e.column === c.name && e.before.length === v.length)) examples.push({ column: c.name, before: v, after: out });
        if (apply) record(w, i, c.key, out, this.id);
      }
      if (unread) notes.push(`${fmt(unread)} values in ${c.name} couldn't be read as dates and were left as they were.`);
      done.push({ col: c, shapes, assumed: shapes.has('xy') && !firstOver12 && !secondOver12 });
    }
    if (done.length === 0 || n === 0) return null;

    // A year column makes "by year" charts possible.
    const added: string[] = [];
    if (apply) {
      for (const { col } of done) {
        const name = `${col.name} year`;
        if (w.cols.some((c) => c.name.toLowerCase() === name.toLowerCase())) continue;
        const key = nextKey(w);
        insertColumn(w, col, { key, name, type: 'number', addedBy: this.id });
        for (const r of w.rows) {
          const v = r[col.key];
          r[key] = typeof v === 'string' && /^\d{4}-/.test(v) ? Number(v.slice(0, 4)) : null;
        }
        added.push(name);
      }
    }
    markTouched(w, this.id, ids);
    if (done.some((d) => d.assumed)) notes.push('No date settled whether the first number is the month or the day, so we read them as month/day/year (US style).');
    const names = done.map((d) => d.col.name);
    const ways = Math.max(...done.map((d) => d.shapes.size));
    return {
      title: 'Dates written the same way',
      headline: `${listWords(names)} ${ways > 1 ? `had dates written ${ways} different ways` : 'had dates written as text'}, like "${examples[0].before}". We rewrote them all as year-month-day, like "${examples[0].after}"${added.length ? `, and added ${listWords(added)} for charts` : ''}.`,
      why: 'Dates written as text don’t sort in time order, and can’t be grouped by year or month.',
      detail: notes.length ? notes.join(' ') : undefined,
      count: n,
      columns: [...names, ...added],
      examples,
    };
  },
});

/* ------------------------------------------- two facts joined in one column */

const SEPARATORS = [' - ', ' | ', ' / ', '-', '|', '/', ':'];
// Each half is a name in its own right: starts with a letter, at least two characters, only letters, digits,
// spaces and a little punctuation. Rules out "A/B test" ("A"), web links ("//site.com"), emails and "Q1-2021".
const PART = /^\p{L}[\p{L}\p{M}\p{N} .&'’()]+$/u;

/** "HR-Florida" holds a department and a place. Splitting them lets you group by either. */
export const joinedColumns = (file: string): FixDef => ({
  id: `${file}:split`,
  kind: 'columns',
  run(w, apply) {
    const found: { col: Column; sep: string; names: [string, string]; example: string }[] = [];
    for (const c of visible(w)) {
      if (!isCategory(w, c)) continue;
      for (const sep of SEPARATORS) {
        // Big files: a quick look at the first values rules most columns out before reading every row.
        if (!mostFit(w, c, (v) => v.split(sep).length === 2)) continue;
        let filled = 0;
        let fits = 0;
        const left = new Set<string>();
        const right = new Set<string>();
        const whole = new Set<string>();
        for (const r of w.rows) {
          const v = r[c.key];
          if (typeof v !== 'string') continue;
          filled++;
          const parts = v.split(sep);
          if (parts.length === 2 && PART.test(parts[0].trim()) && PART.test(parts[1].trim())) {
            fits++;
            left.add(parts[0].trim());
            right.add(parts[1].trim());
            whole.add(v);
          }
        }
        // Both halves must repeat: fewer different halves than different wholes means it's two facts, not one name.
        if (filled < 10 || fits / filled < 0.95 || left.size >= whole.size || right.size >= whole.size || left.size < 2 || right.size < 2) continue;
        const fromHeader = c.name.split(/[_\-/| ]+/).filter(Boolean);
        const names: [string, string] =
          fromHeader.length === 2 ? [fromHeader[0], fromHeader[1]] : [`${c.name} (first part)`, `${c.name} (second part)`];
        const taken = new Set(w.cols.map((x) => x.name.toLowerCase()));
        for (let k = 0; k < 2; k++) if (taken.has(names[k].toLowerCase())) names[k] = `${names[k]} (from ${c.name})`;
        found.push({ col: c, sep, names, example: [...whole][0] });
        break;
      }
    }
    if (found.length === 0) return null;

    if (apply) {
      for (const f of found) {
        const keys = [nextKey(w), nextKey(w) + 1];
        insertColumn(w, f.col, { key: keys[0], name: f.names[0], type: 'text', addedBy: this.id });
        insertColumn(w, w.cols.find((c) => c.key === keys[0])!, { key: keys[1], name: f.names[1], type: 'text', addedBy: this.id });
        for (const r of w.rows) {
          const v = r[f.col.key];
          const parts = typeof v === 'string' ? v.split(f.sep) : [];
          const ok = parts.length === 2;
          r[keys[0]] = ok ? parts[0].trim() : null;
          r[keys[1]] = ok ? parts[1].trim() : null;
        }
        f.col.hiddenBy = { fixId: this.id, reason: `It was split into ${f.names[0]} and ${f.names[1]}.` };
      }
    }
    const f = found[0];
    const [a, b] = f.example.split(f.sep).map((p) => p.trim());
    return {
      title: 'Joined column split in two',
      headline: `${f.col.name} held two things in one, like "${f.example}". We split it into ${f.names[0]} ("${a}") and ${f.names[1]} ("${b}").`,
      why: `Now you can count by ${f.names[0]} or by ${f.names[1]} on its own.`,
      detail: found.length > 1 ? `We did the same for ${listWords(found.slice(1).map((x) => x.col.name))}.` : undefined,
      count: found.length,
      columns: found.flatMap((x) => [x.col.name, ...x.names]),
      examples: found.slice(0, MAX_EXAMPLES).map((x) => ({ column: x.col.name, before: x.example, after: x.example.split(x.sep).map((p) => p.trim()).join('  +  ') })),
    };
  },
});

/* --------------------------------------------- yes/no written several ways */

const YES = new Set(['yes', 'y', 'true', 't']);
const NO = new Set(['no', 'n', 'false', 'f']);

export const yesNo = (file: string): FixDef => ({
  id: `${file}:yes-no`,
  kind: 'cells',
  run(w, apply) {
    const ids = new Set<number>();
    const examples: Example[] = [];
    const cols = new Set<string>();
    let n = 0;
    for (const c of visible(w)) {
      if (c.type !== 'text') continue;
      const spellings = new Set<string>();
      let fits = true;
      for (const r of w.rows) {
        const v = r[c.key];
        if (v === null) continue;
        const k = String(v).trim().toLowerCase();
        if (!YES.has(k) && !NO.has(k)) {
          fits = false;
          break;
        }
        spellings.add(String(v));
      }
      // Only when the same answer is written more than one way ("Yes", "TRUE", "y"). Single letters alone
      // ("T", "F", "N") could be anything, like grades or sizes, so at least one answer must be a whole word.
      if (!fits || spellings.size <= 2 || ![...spellings].some((s) => s.trim().length > 1)) continue;
      for (let i = 0; i < w.rows.length; i++) {
        const v = w.rows[i][c.key];
        if (v === null) continue;
        const to = YES.has(String(v).trim().toLowerCase()) ? 'Yes' : 'No';
        if (v === to) continue;
        n++;
        ids.add(w.ids[i]);
        cols.add(c.name);
        if (examples.length < MAX_EXAMPLES && !examples.some((e) => e.before === v)) examples.push({ column: c.name, before: String(v), after: to });
        if (apply) record(w, i, c.key, to, this.id);
      }
    }
    if (n === 0) return null;
    markTouched(w, this.id, ids);
    return {
      title: 'Yes and No written one way',
      headline: `${listWords([...cols])} said yes or no in several ways, like "${examples[0].before}". We wrote them all as "Yes" or "No".`,
      why: 'Otherwise "TRUE" and "Yes" are counted as two different answers.',
      count: n,
      columns: [...cols],
      examples,
    };
  },
});

/* ------------------------------------------------ the same ID on many rows */

const ID_SHAPE = (v: Cell) => String(v).replace(/[A-Za-z]/g, 'a').replace(/\d/g, '9');
// The same, with any run of letters or digits counted once: EMP1 and EMP10 are one kind of ID.
const LOOSE_SHAPE = (v: Cell) => String(v).replace(/[A-Za-z]+/g, 'a').replace(/\d+/g, '9');
// Shapes of dates ("9999-99-99", "99/99/9999"), times ("99:99") and decimals ("999.99", "-99.9999").
const NOT_ID_SHAPE = /^(9{4}[-/.]9{1,2}[-/.]9{1,2}|9{1,2}[-/.]9{1,2}[-/.]9{2,4})([ a]9{1,2}:9{2}.*)?$|^9{1,2}:9{2}|^-?9+\.9+$/;

/**
 * A quick look at the first values: an ID column is nearly all different values, and (for text IDs like
 * EMP1234) of one shape. Numeric codes skip the shape test: 7 and 1234 are both fine as IDs.
 */
function looksUniqueAtFirst(w: Work, c: Column, sameShape = true, sample = 3000): boolean {
  const seen = new Set<Cell>();
  const shapes = new Map<string, number>();
  let filled = 0;
  for (const r of w.rows) {
    const v = r[c.key];
    if (v === null) continue;
    filled++;
    seen.add(v);
    const s = LOOSE_SHAPE(v);
    shapes.set(s, (shapes.get(s) ?? 0) + 1);
    if (filled >= sample) break;
  }
  return filled > 0 && seen.size / filled >= 0.85 && (!sameShape || Math.max(...shapes.values()) / filled >= 0.9);
}

/** Flags, never deletes: only a person can tell which of two different rows is right. */
export const repeatedIds = (file: string): FixDef => ({
  id: `${file}:repeated-ids`,
  kind: 'flag',
  run(w) {
    for (const c of visible(w)) {
      if (!looksUniqueAtFirst(w, c)) continue;
      const counts = new Map<Cell, number[]>();
      const shapes = new Map<string, number>();
      const loose = new Map<string, number>();
      let filled = 0;
      w.rows.forEach((r, i) => {
        const v = r[c.key];
        if (v === null) return;
        filled++;
        const list = counts.get(v) ?? [];
        list.push(i);
        counts.set(v, list);
        const s = ID_SHAPE(v);
        shapes.set(s, (shapes.get(s) ?? 0) + 1);
        const l = LOOSE_SHAPE(v);
        loose.set(l, (loose.get(l) ?? 0) + 1);
      });
      if (filled < 20 || counts.size / filled < 0.9 || counts.size === filled) continue;
      // An ID has one fixed shape (like EMP1234) and mixes letters or is named like an ID. Dates, times and
      // amounts with decimals also have one shape, but the same day or price on two rows is normal.
      const [shape] = [...shapes.entries()].sort((a, b) => b[1] - a[1])[0];
      if (NOT_ID_SHAPE.test(shape)) continue;
      const topShape = Math.max(...loose.values());
      // A column of amounts (salaries, prices) is nearly all different too; only a name says it holds IDs.
      if (c.type === 'number' && !CODE_NAME.test(c.name)) continue;
      const looksLikeId = topShape / filled >= 0.95 && (/\d/.test(shape) || /(^|[\s_])id$/i.test(c.name));
      if (!looksLikeId) continue;
      const repeated = [...counts.entries()].filter(([, rows]) => rows.length > 1);
      if (repeated.length === 0) continue;
      const ids = new Set<number>(repeated.flatMap(([, rows]) => rows.map((i) => w.ids[i])));
      markTouched(w, this.id, ids);
      return {
        title: 'Same ID on more than one row',
        headline: `${fmt(repeated.length)} ${c.name} values appear on more than one row with different details, like "${repeated[0][0]}". We kept them all, because only you can tell which row is right.`,
        why: 'An ID should point to one thing. Two different rows with the same ID usually means one of them is out of date.',
        count: repeated.length,
        columns: [c.name],
        examples: [],
      };
    }
    return null;
  },
});
