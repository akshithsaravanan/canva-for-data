import { useRef, useState } from 'react';
import { FORMATS, isSupported } from '../clean/formats';

/*
 * Design notes (dashboard-design skill):
 * - "Clean data: Yes | No" is a small segmented control beside the button it changes; the pick gets a soft
 *   tinted fill and a faint ring, never a heavy edge. Wordless: no explanation lines.
 * - The main button names what will happen ("Clean my data" / "Analyze my data"), not "Submit".
 */

export type Mode = 'clean' | 'asIs';

const CHOICES: { mode: Mode; label: string }[] = [
  { mode: 'clean', label: 'Yes' },
  { mode: 'asIs', label: 'No' },
];

/**
 * Files are collected first and read only when the user presses the button,
 * so they can pick files one at a time, from different folders, and check the list.
 */
export function Upload({ onFiles, onSample }: { onFiles: (f: File[], mode: Mode) => void; onSample: (mode: Mode) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [picked, setPicked] = useState<File[]>([]);
  const [format, setFormat] = useState(0);
  const [mode, setMode] = useState<Mode>('clean');

  const add = (files: File[]) => {
    if (files.length === 0) return;
    setPicked((prev) => {
      const names = new Set(files.map((f) => f.name));
      return [...prev.filter((f) => !names.has(f.name)), ...files];
    });
  };
  const remove = (name: string) => setPicked((prev) => prev.filter((f) => f.name !== name));
  const readable = picked.filter((f) => isSupported(f.name));

  const modePick = (
    <fieldset className="mode-pick">
      <legend>Clean data:</legend>
      <div className="mode-options">
        {CHOICES.map((c) => (
          <label key={c.mode} className={`mode-option${mode === c.mode ? ' is-selected' : ''}`}>
            <input type="radio" name="mode" value={c.mode} checked={mode === c.mode} onChange={() => setMode(c.mode)} />
            {c.label}
          </label>
        ))}
      </div>
    </fieldset>
  );

  return (
    <main
      className={`upload${over ? ' is-over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        add([...e.dataTransfer.files]);
      }}
    >
      <h1 className="upload-title">Drop your data here.</h1>

      <div className="dropzone">
        {picked.length > 0 && (
          <ul className="picked" aria-label="Files you picked">
            {picked.map((f) => (
              <li key={f.name} className={isSupported(f.name) ? '' : 'is-unreadable'}>
                <span className="picked-name">{f.name}</span>
                <span className="picked-size">{isSupported(f.name) ? fileSize(f.size) : 'We can’t read this type of file'}</span>
                <button className="picked-remove" onClick={() => remove(f.name)} aria-label={`Remove ${f.name}`}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="dropzone-actions">
          {readable.length > 0 ? (
            <>
              <button className="btn" onClick={() => onFiles(readable, mode)}>
                {mode === 'clean' ? 'Clean my data' : 'Analyze my data'}
              </button>
              {modePick}
              <button className="btn-quiet" onClick={() => input.current?.click()}>
                Add more files
              </button>
            </>
          ) : (
            <>
              <button className="btn" onClick={() => input.current?.click()}>
                Choose files
              </button>
              {modePick}
              <button className="btn-quiet" onClick={() => onSample(mode)}>
                Try it with 120 years of Olympic results
              </button>
            </>
          )}
        </div>
        <label className="format-pick">
          <span>Choose file format</span>
          <select value={format} onChange={(e) => setFormat(Number(e.target.value))}>
            {FORMATS.map((f, i) => (
              <option key={f.label} value={i}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
        <input
          ref={input}
          type="file"
          accept={FORMATS[format].ext.join(',')}
          multiple
          hidden
          onChange={(e) => {
            add([...(e.target.files ?? [])]);
            e.target.value = '';
          }}
        />
      </div>
    </main>
  );
}

function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
