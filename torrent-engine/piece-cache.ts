import { lstat, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

const marker = '.samsung-subtitle-piece-cache-v1';
const signature = 'samsung-subtitle-piece-cache-v1\n';
export async function ownedPieceCache(directory: string, maxBytes = 2 * 1024 ** 3) {
  const root = await lstat(directory);
  if (!root.isDirectory() || root.isSymbolicLink()) throw Error('invalid_piece_cache_directory');
  const mark = join(directory, marker);
  try {
    if ((await lstat(mark)).isSymbolicLink() || await readFile(mark, 'utf8') !== signature) throw Error('unowned_piece_cache');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if ((await readdir(directory)).length) throw Error('unowned_piece_cache');
    await writeFile(mark, signature, { mode: 0o600, flag: 'wx' });
  }
  let measurement: { at: number; bytes: number } | undefined;
  let reading: Promise<number> | undefined;
  async function clear() {
    for (const name of await readdir(directory)) {
      if (name !== marker) await rm(join(directory, name), { recursive: true, force: true });
    }
    measurement = undefined;
  }
  async function bytes(): Promise<number> {
    if (measurement && Date.now() - measurement.at < 5000) return measurement.bytes;
    if (reading) return reading;
    reading = (async () => {
      let total = 0, entries = 0;
      const todo = [directory];
      while (todo.length) {
        for (const file of await readdir(todo.pop()!, { withFileTypes: true })) {
          if (++entries > 20000) throw Error('piece_cache_entry_budget');
          const path = join(file.parentPath, file.name);
          const stat = await lstat(path).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
          if (!stat || stat.isSymbolicLink()) continue;
          if (stat.isDirectory()) todo.push(path); else total += stat.blocks * 512;
        }
      }
      measurement = { at: Date.now(), bytes: total }; return total;
    })().finally(() => { reading = undefined; });
    return reading;
  }
  async function check() { if (await bytes() > maxBytes - 8 * 1024 ** 2) throw Error('piece_cache_budget'); }
  await clear();
  return { clear, bytes, check };
}
