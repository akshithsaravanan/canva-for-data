import type { CleanSummary } from '../clean/types';

const fmt = (n: number) => n.toLocaleString('en-US');

/** A short plain-English summary of what happened to the rows, shown under "What we changed". */
export function RowSummary({ summary }: { summary: CleanSummary }) {
  const { before, after, files } = summary;
  const main = files.find((f) => f.role === 'main')!;
  const lookups = files.filter((f) => f.role === 'lookup');
  const fixes = summary.fixes.filter((f) => f.kind !== 'note');
  const on = fixes.filter((f) => f.on).length;
  const several = files.length > 1;

  const matched = lookups.length > 0 ? `We matched ${main.fileName} with ${lookups.map((l) => l.fileName).join(' and ')}. ` : '';
  const rows =
    before.rows === after.rows
      ? `${main.fileName} has ${fmt(after.rows)} rows. `
      : `${main.fileName} went from ${fmt(before.rows)} rows to ${fmt(after.rows)}. `;
  const rest = `We made ${on} ${on === 1 ? 'fix' : 'fixes'}${on !== fixes.length ? ` (${fixes.length - on} switched off)` : ''}. Your original ${several ? 'files stay' : 'file stays'} exactly as ${several ? 'they were' : 'it was'}, and you can switch any fix off.`;

  return <p className="row-summary">{matched + rows + rest}</p>;
}
