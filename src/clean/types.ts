/** A single value in a table. Text, a number, or empty. */
export type Cell = string | number | null;

export type ColumnType = 'number' | 'text';

/** A file as it was read, before any cleaning. Never modified. */
export interface RawTable {
  fileName: string;
  columns: string[];
  rows: Cell[][];
  /** Things we noticed while reading that don't change any value. */
  readNotes: string[];
}

export interface Column {
  /** Stable index into each row array. Never reused. */
  key: number;
  name: string;
  type: ColumnType;
  /** Set when a fix hid this column; the plain-English reason. */
  hiddenBy?: { fixId: string; reason: string };
  /** Set when a fix added this column (e.g. a lookup join). */
  addedBy?: string;
}

export interface CellChange {
  before: Cell;
  fixId: string;
}

export interface Example {
  column?: string;
  before: string;
  after: string;
}

/** 'flag' points something out and shows the rows, but changes nothing. */
export type FixKind = 'cells' | 'rows' | 'columns' | 'join' | 'note' | 'flag';

/** What one cleaning step found, in words a non-technical person can read. */
export interface FixReport {
  id: string;
  fileName: string;
  kind: FixKind;
  /** Short label, e.g. "Copies removed". */
  title: string;
  /** One or two plain sentences: what we did. */
  headline: string;
  /** One plain sentence: why it matters. */
  why: string;
  /** Extra fact computed from the data, e.g. where most copies were. */
  detail?: string;
  count: number;
  columns: string[];
  examples: Example[];
  /** Whether the change is currently applied. Notes are always "on". */
  on: boolean;
  canTurnOff: boolean;
}

export interface ColumnSummary {
  name: string;
  type: ColumnType;
  empty: number;
  distinct: number;
  /** Most common values (text) — up to 30. */
  top?: { value: string; count: number }[];
  min?: number;
  max?: number;
  addedBy?: string;
}

export interface FileSummary {
  fileName: string;
  role: 'main' | 'lookup';
  rows: number;
  columns: number;
}

export interface CleanSummary {
  files: FileSummary[];
  before: { rows: number; columns: number };
  after: { rows: number; columns: number };
  columns: ColumnSummary[];
  hiddenColumns: { name: string; reason: string }[];
  fixes: FixReport[];
  /** Columns the user made by grouping another column's values. */
  groupColumns?: GroupColumnInfo[];
}

/**
 * A column the user makes from another one by putting its values into groups they name, like NOC "DEN" and
 * "NED" → "EU". Every value not put in a group (and every empty cell) gets `other`, e.g. "Unknown".
 */
export interface GroupSpec {
  id: string;
  /** The column whose values are grouped. */
  source: string;
  /** The new column's name. */
  name: string;
  groups: { label: string; values: (string | number)[] }[];
  other: string;
}

/** A grouped column as it came out: its spec, the name it got, and how many rows fell outside every group. */
export interface GroupColumnInfo extends GroupSpec {
  /** Set when the source column isn't in the data any more (say a fix that made it was switched off). */
  missing?: boolean;
  /** Rows that got `other`. */
  otherRows: number;
}

export interface Settings {
  /** Fix ids the user switched off. */
  off: string[];
  /** Fix ids the user switched on (only matters when asIs is true). */
  on?: string[];
  /**
   * The user said their data is already clean. Fixes are still found, so they can see and switch them on,
   * but start switched off. Matching a lookup file and flags start on: they combine or point, not change.
   */
  asIs?: boolean;
  /** Columns the user made by grouping values. Made after cleaning, from the cleaned values. */
  groups?: GroupSpec[];
}

/** Which rows the table should show. */
export type View =
  | { kind: 'cleaned' }
  | { kind: 'original' }
  | { kind: 'fix'; fixId: string };

/** One row as the table draws it. */
export interface DisplayRow {
  /** 1-based row number in the original file. */
  line: number;
  cells: Cell[];
  /** Same length as cells; set where a fix changed the value. */
  changes: (CellChange | null)[];
  /** Set when this row was removed by a fix. */
  removedBy?: string;
}

export interface DisplayColumn {
  name: string;
  type: ColumnType;
  added?: boolean;
  /** Shown only in a fix view, for a column that fix hid. */
  hiddenReason?: string;
  /** The column this view is about. */
  focus?: boolean;
}
