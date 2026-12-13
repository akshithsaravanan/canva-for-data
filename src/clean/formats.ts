/** File types we can read. Kept apart from the readers so the page can check names without loading them. */
export const SUPPORTED = ['.csv', '.tsv', '.txt', '.xlsx', '.xls', '.ods', '.json', '.jsonl', '.ndjson', '.parquet'];
export const SUPPORTED_LABEL = 'CSV, TSV, Excel (.xlsx, .xls), OpenDocument (.ods), JSON, JSON Lines and Parquet';

/** Choices for the "File format" dropdown on the upload page. Each limits the file picker to those endings. */
export const FORMATS: { label: string; ext: string[] }[] = [
  { label: 'Any format we support', ext: SUPPORTED },
  { label: 'CSV (.csv)', ext: ['.csv', '.txt'] },
  { label: 'TSV (.tsv)', ext: ['.tsv', '.txt'] },
  { label: 'Excel (.xlsx, .xls)', ext: ['.xlsx', '.xls'] },
  { label: 'OpenDocument (.ods)', ext: ['.ods'] },
  { label: 'JSON (.json)', ext: ['.json'] },
  { label: 'JSON Lines (.jsonl)', ext: ['.jsonl', '.ndjson'] },
  { label: 'Parquet (.parquet)', ext: ['.parquet'] },
];

export function extension(fileName: string): string {
  const i = fileName.lastIndexOf('.');
  return i < 0 ? '' : fileName.slice(i).toLowerCase();
}

export function isSupported(fileName: string): boolean {
  return SUPPORTED.includes(extension(fileName));
}
