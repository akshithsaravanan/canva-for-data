import type { FixReport } from '../clean/types';

/*
 * A short heading for each fix that says exactly what changed, using a real value from the file:
 * "NA" replaced with empty, "1 star" changed to 1, "Japan-1" changed to "Japan".
 * The fix's own title is the fallback.
 */

const short = (v: string, max = 22) => (v.length > max ? `${v.slice(0, max - 1)}…` : v);
const quote = (v: string) => `"${short(v)}"`;
const names = (cols: string[]) => (cols.length <= 2 ? cols.join(' and ') : `${cols.slice(0, 2).join(', ')} and ${cols.length - 2} more`);

export function fixHeading(fix: FixReport): string {
  const rule = fix.id.startsWith('join:') ? 'join' : fix.id.split(':').slice(1).join(':');
  const ex = fix.examples[0];
  const words = [...new Set(fix.examples.map((e) => e.before))];
  switch (rule) {
    case 'missing-words':
      return words.length === 0
        ? fix.title
        : `${words.slice(0, 2).map(quote).join(' and ')}${words.length > 2 ? ' and others' : ''} replaced with empty`;
    case 'extra-spaces':
      return 'Extra spaces removed';
    case 'broken-characters':
      return 'Broken "�" marks removed';
    case 'number-symbols':
    case 'number-units':
      return ex ? `${quote(ex.before)} changed to ${ex.after}` : fix.title;
    case 'spelling':
    case 'numbered-names':
      return ex ? `${quote(ex.before)} changed to ${quote(ex.after)}` : fix.title;
    case 'words-in-numbers':
      return `Text in ${names(fix.columns)} replaced with empty`;
    case 'codes':
      return `${names(fix.columns)} kept as labels, not numbers`;
    case 'dates':
      return 'Dates written as year-month-day';
    case 'yes-no':
      return 'Yes and No written one way';
    case 'split': {
      // columns lists each split column followed by its two new columns: [joined, first, second, joined2, ...].
      const [joined, first, second] = fix.columns;
      if (!second) return fix.title;
      return fix.count > 1 ? `${joined} and ${fix.count - 1} more split in two` : `${joined} split into ${first} and ${second}`;
    }
    case 'repeated-column':
      return `${names(fix.columns)} hidden (it repeats other columns)`;
    case 'exact-copies':
      return `${fix.count.toLocaleString('en-US')} copied ${fix.count === 1 ? 'row' : 'rows'} removed`;
    default:
      return fix.title;
  }
}
