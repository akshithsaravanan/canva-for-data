import { useEffect, useState } from 'react';
import type { CleanSummary, FixReport, View } from '../clean/types';
import { RowSummary } from './Headline';
import { fixHeading } from './fixHeading';

/*
 * Each fix is one line a non-technical person can scan: what changed, in their data's own words
 * ("NA" replaced with empty), and an On/Off switch. Opening it shows one plain sentence and a link
 * to the rows it changed. Everything else (why, detail, examples) was cut to keep the list short.
 */

interface Props {
  summary: CleanSummary;
  view: View;
  busy: boolean;
  onToggle: (fixId: string) => void;
  onShow: (fixId: string) => void;
}

export function ChangeList({ summary, view, busy, onToggle, onShow }: Props) {
  const fixes = summary.fixes.filter((f) => f.kind !== 'note');
  const files = [...new Set(fixes.map((f) => f.fileName))];
  const mainFile = summary.files.find((f) => f.role === 'main')!.fileName;
  const [open, setOpen] = useState(false);
  const on = fixes.filter((f) => f.on).length;

  // Arriving from "See it on the Clean page" (or any "Show…" link) opens the list so the fix is in view.
  useEffect(() => {
    if (view.kind === 'fix') setOpen(true);
  }, [view]);

  return (
    <section className="changes" aria-busy={busy}>
      <h2 className="rail-heading">
        <button className="dropdown-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span>What we changed</span>
          <span className="dropdown-count">
            {fixes.length === 0 ? 'nothing' : `${on} ${on === 1 ? 'fix' : 'fixes'}${on !== fixes.length ? `, ${fixes.length - on} off` : ''}`}
          </span>
          <span className="dropdown-chevron" aria-hidden>
            {open ? '▾' : '▸'}
          </span>
        </button>
      </h2>
      <RowSummary summary={summary} />
      {open && (
        <>
          {fixes.length === 0 && <p className="about-text">This file was already tidy. We didn’t need to change anything.</p>}
          {files.map((file) => (
            <div key={file}>
              {files.length > 1 && <h3 className="changes-file">{file === mainFile ? `In ${file}` : `In ${file}, before matching`}</h3>}
              <ol className="fix-list">
                {fixes
                  .filter((f) => f.fileName === file)
                  .map((f) => (
                    <FixItem
                      key={f.id}
                      fix={f}
                      active={view.kind === 'fix' && view.fixId === f.id}
                      showable={f.fileName === mainFile}
                      busy={busy}
                      onToggle={() => onToggle(f.id)}
                      onShow={() => onShow(f.id)}
                    />
                  ))}
              </ol>
            </div>
          ))}
        </>
      )}
    </section>
  );
}

function showLabel(fix: FixReport, active: boolean): string {
  if (active) return 'Show all rows again';
  if (fix.kind === 'rows') return 'Show the removed rows';
  if (fix.kind === 'join') return 'Show the matched columns';
  if (fix.kind === 'columns') return 'Show the hidden column';
  if (fix.kind === 'flag') return 'Show these rows';
  return 'Show the rows this changed';
}

function FixItem(props: {
  fix: FixReport;
  active: boolean;
  showable: boolean;
  busy: boolean;
  onToggle: () => void;
  onShow: () => void;
}) {
  const { fix, active, showable, busy, onToggle, onShow } = props;
  const [open, setOpen] = useState(active);
  // Opened from elsewhere (e.g. the Analyze page's "See it on the Clean page"): show its sentence too.
  useEffect(() => {
    if (active) setOpen(true);
  }, [active]);

  return (
    <li className={`fix${fix.on ? '' : ' is-off'}${active ? ' is-active' : ''}`}>
      <div className="fix-head">
        <button className="fix-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="fix-chevron" aria-hidden>
            {open ? '▾' : '▸'}
          </span>
          <span className="fix-title">{fixHeading(fix)}</span>
        </button>
        {fix.canTurnOff && (
          <button
            role="switch"
            aria-checked={fix.on}
            aria-label={`${fixHeading(fix)}: ${fix.on ? 'on' : 'off'}`}
            className="switch"
            disabled={busy}
            onClick={onToggle}
            title={fix.on ? 'Switch this fix off' : 'Switch this fix back on'}
          >
            <span className="switch-label">{fix.on ? 'On' : 'Off'}</span>
            <span className="switch-track" aria-hidden>
              <span className="switch-thumb" />
            </span>
          </button>
        )}
      </div>
      {open && (
        <div className="fix-body">
          <p className="fix-headline">{fix.on ? fix.headline : 'Switched off, so these values stay as they were.'}</p>
          {showable && (
            <button className="link" onClick={onShow} aria-pressed={active}>
              {showLabel(fix, active)}
            </button>
          )}
        </div>
      )}
    </li>
  );
}
