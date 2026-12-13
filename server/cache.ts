/*
 * A small cache of AI replies, kept in memory and saved to a JSON file in the logs folder, so it survives a
 * server restart. Used for column explanations and for chat answers: asking the same thing about the same data
 * gives the same reply, and costs nothing the second time.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The key for a request: a hash of everything that can change the reply. */
export const hashOf = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function diskCache<T>(fileName: string, dir: () => string, maxEntries = 5000) {
  let mem: Map<string, T> | null = null;
  const file = () => join(dir(), fileName);

  async function load(): Promise<Map<string, T>> {
    if (mem) return mem;
    try {
      mem = new Map(Object.entries(JSON.parse(await readFile(file(), 'utf8')) as Record<string, T>));
    } catch {
      mem = new Map();
    }
    return mem;
  }

  return {
    async get(key: string): Promise<T | undefined> {
      return (await load()).get(key);
    },
    async set(key: string, value: T) {
      const m = await load();
      m.delete(key);
      m.set(key, value);
      // Oldest first in a Map, so the file can't grow without end.
      while (m.size > maxEntries) m.delete(m.keys().next().value!);
      try {
        await mkdir(dir(), { recursive: true });
        await writeFile(file(), JSON.stringify(Object.fromEntries(m)));
      } catch {
        // Not saving only means the next identical question asks again.
      }
    },
    /** For tests: forget the in-memory copy so the next call reads the file again. */
    reset() {
      mem = null;
    },
  };
}
