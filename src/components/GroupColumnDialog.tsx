import { useEffect, useMemo, useRef, useState } from 'react';
import type { CleanClient } from '../clean/client';
import type { CleanSummary, GroupSpec } from '../clean/types';

/*
 * "Group a column": make a new column from an existing one by putting its values into groups the user names.
 * Pick a column, tick some values, type a group name, "Add to group". Repeat. Every value left out gets the
 * "everything else" label (Unknown by default), so the new column never has silent blanks.
 */

type Value = string | number;
type Group = GroupSpec['groups'][number];

const keyOf = (v: Value) => String(v).trim();
const newId = () => Math.random().toString(36).slice(2, 10);
// The worker lists at most this many values (most common first for text).
const LISTED = 1000;

interface Props {
  client: CleanClient;
  summary: CleanSummary;
  /** Set when changing a grouped column that already exists. */
  editing?: GroupSpec;
  busy: boolean;
  onSave: (spec: GroupSpec) => void;
  onClose: () => void;
}

export function GroupColumnDialog({ client, summary, editing, busy, onSave, onClose }: Props) {
  // Any column can be grouped, except the one being edited (it would be grouping itself).
  const columns = summary.columns.filter((c) => !editing || c.name !== summary.groupColumns?.find((g) => g.id === editing.id)?.name);
  const [source, setSource] = useState(editing?.source ?? '');
  const [name, setName] = useState(editing?.name ?? '');
  const [groups, setGroups] = useState<Group[]>(editing?.groups ?? []);
  const [other, setOther] = useState(editing?.other ?? 'Unknown');
  const [values, setValues] = useState<{ value: Value; count: number }[] | null>(null);
  const [search, setSearch] = useState('');
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [label, setLabel] = useState('');
  const first = useRef<HTMLSelectElement>(null);

  useEffect(() => first.current?.focus(), []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onClose();
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [busy, onClose]);

  // The chosen column's values, with how often each appears.
  useEffect(() => {
    if (!source) return setValues(null);
    let live = true;
    setValues(null);
    client
      .values(source)
      .then((v) => live && setValues(v))
      .catch(() => live && setValues([]));
    return () => {
      live = false;
    };
  }, [client, source]);

  const inGroup = useMemo(() => {
    const m = new Map<string, string>();
    for (const g of groups) for (const v of g.values) m.set(keyOf(v), g.label);
    return m;
  }, [groups]);

  const shown = (values ?? []).filter((v) => String(v.value).toLowerCase().includes(search.trim().toLowerCase()));

  const pickColumn = (col: string) => {
    setSource(col);
    // A new column's values are different, so groups from the old one no longer apply.
    setGroups([]);
    setChecked(new Set());
    setSearch('');
    if (!name.trim() || name === `${source} group`) setName(col ? `${col} group` : '');
  };

  const toggle = (v: Value) =>
    setChecked((s) => {
      const next = new Set(s);
      const k = keyOf(v);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });

  // Put the ticked values in the named group (an existing one with that name, or a new one). A value is in one group.
  const addToGroup = () => {
    const name = label.trim();
    if (!name || checked.size === 0 || !values) return;
    const picked = values.filter((v) => checked.has(keyOf(v.value))).map((v) => v.value);
    setGroups((gs) => {
      const rest = gs.map((g) => ({ ...g, values: g.values.filter((v) => !checked.has(keyOf(v))) }));
      const at = rest.findIndex((g) => g.label.trim().toLowerCase() === name.toLowerCase());
      if (at >= 0) rest[at] = { ...rest[at], values: [...rest[at].values, ...picked] };
      else rest.push({ label: name, values: picked });
      return rest.filter((g) => g.values.length > 0);
    });
    setChecked(new Set());
    setLabel('');
  };

  const removeValue = (gi: number, v: Value) =>
    setGroups((gs) => gs.map((g, i) => (i === gi ? { ...g, values: g.values.filter((x) => keyOf(x) !== keyOf(v)) } : g)).filter((g) => g.values.length > 0));

  const ready = source && groups.some((g) => g.label.trim() && g.values.length);
  const save = () => {
    if (!ready) return;
    onSave({
      id: editing?.id ?? newId(),
      source,
      name: name.trim() || `${source} group`,
      groups: groups.filter((g) => g.label.trim() && g.values.length).map((g) => ({ ...g, label: g.label.trim() })),
      other: other.trim() || 'Unknown',
    });
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal group-dialog" role="dialog" aria-modal="true" aria-labelledby="group-title">
        <h2 id="group-title" className="rail-heading">
          {editing ? 'Change grouped column' : 'Group a column'}
        </h2>

        <div className="group-fields">
          <label className="group-field">
            <span>Column to group</span>
            <select ref={first} value={source} onChange={(e) => pickColumn(e.target.value)} disabled={busy}>
              <option value="">Choose a column</option>
              {columns.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="group-field">
            <span>New column name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="For example: Region" disabled={busy} maxLength={80} />
          </label>
        </div>

        {source && (
          <div className="group-body">
            <section className="group-values" aria-label={`Values of ${source}`}>
              <input className="group-search" placeholder={`Find a ${source}`} aria-label={`Find a ${source}`} value={search} onChange={(e) => setSearch(e.target.value)} />
              {values === null ? (
                <p className="group-hint">Loading values…</p>
              ) : (
                <ul>
                  {shown.map((v) => {
                    const k = keyOf(v.value);
                    const g = inGroup.get(k);
                    return (
                      <li key={k}>
                        <label>
                          <input type="checkbox" checked={checked.has(k)} onChange={() => toggle(v.value)} />
                          <span className="group-value">{String(v.value)}</span>
                          {g && <span className="group-tag">{g}</span>}
                          <span className="filterbar-count">{v.count.toLocaleString('en-US')}</span>
                        </label>
                      </li>
                    );
                  })}
                  {shown.length === 0 && <li className="group-hint">Nothing matches.</li>}
                </ul>
              )}
              {values && values.length >= LISTED && <p className="group-hint">Showing the {LISTED.toLocaleString('en-US')} most common values. Use the search to find others.</p>}
              <div className="group-add">
                <input
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && addToGroup()}
                  placeholder="Group name, e.g. EU"
                  aria-label="Group name"
                  maxLength={60}
                />
                <button className="btn btn-small" onClick={addToGroup} disabled={!label.trim() || checked.size === 0}>
                  Add {checked.size || ''} to group
                </button>
              </div>
            </section>

            <section className="group-list" aria-label="Your groups">
              {groups.length === 0 ? (
                <p className="group-hint">Tick some values, type a group name, and press “Add to group”.</p>
              ) : (
                <ul>
                  {groups.map((g, gi) => (
                    <li key={gi} className="group-item">
                      <input
                        className="group-label"
                        value={g.label}
                        aria-label="Group name"
                        onChange={(e) => setGroups((gs) => gs.map((x, i) => (i === gi ? { ...x, label: e.target.value } : x)))}
                      />
                      <div className="group-chips">
                        {g.values.map((v) => (
                          <button key={keyOf(v)} className="group-chip" onClick={() => removeValue(gi, v)} title={`Take ${String(v)} out of ${g.label}`}>
                            {String(v)} <span aria-hidden>×</span>
                          </button>
                        ))}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <label className="group-field group-other">
                <span>Everything else</span>
                <input value={other} onChange={(e) => setOther(e.target.value)} placeholder="Unknown" maxLength={60} />
              </label>
            </section>
          </div>
        )}

        <div className="group-actions">
          <button className="btn-quiet" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn" onClick={save} disabled={!ready || busy}>
            {busy ? 'Adding…' : editing ? 'Save changes' : 'Add column'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** The rail's list of grouped columns, each with Change and Remove. */
export function GroupedColumns({
  summary,
  busy,
  onEdit,
  onRemove,
}: {
  summary: CleanSummary;
  busy: boolean;
  onEdit: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  const items = summary.groupColumns ?? [];
  if (items.length === 0) return null;
  return (
    <section className="grouped" aria-label="Your grouped columns">
      <h2 className="rail-heading">Your grouped columns</h2>
      <ul>
        {items.map((g) => (
          <li key={g.id}>
            <p className="grouped-name">{g.name}</p>
            <p className="grouped-sub">
              {g.missing
                ? `${g.source} isn't in the data right now, so this column is left out.`
                : `From ${g.source}: ${g.groups.map((x) => x.label).join(', ')}, everything else “${g.other}”.`}
            </p>
            <div className="grouped-actions">
              <button className="link" onClick={() => onEdit(g.id)} disabled={busy}>
                Change
              </button>
              <button className="link" onClick={() => onRemove(g.id)} disabled={busy}>
                Remove
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
