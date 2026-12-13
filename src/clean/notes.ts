import type { FixReport } from './types';

/*
 * Notes about reading the files come in two sorts. Most only reassure ("separated by semicolons, we read them
 * correctly") and stay out of the way. A few say some data was left out or came in empty, and the user needs to
 * know: those are shown above the page. The sentences matched here are the ones parse.ts and pipeline.ts write.
 */
const LEFT_OUT = /left it out|were not read|so (it is|they are) empty here|so we skipped them/;

export function needsAttention(f: FixReport): boolean {
  return f.kind === 'note' && LEFT_OUT.test(f.headline);
}
