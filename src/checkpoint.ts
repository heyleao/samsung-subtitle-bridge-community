import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, open, rename, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { SubtitleBlock } from '@covil/mkv-core';
import type { Config } from './types.js';
import { SafeError } from './types.js';

interface SavedBlock {
  trackNumber: number;
  timestampMs: number;
  durationMs: number | null;
  data: string;
  additions: string | null;
}
const MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

function encode(block: SubtitleBlock): SavedBlock {
  return {
    trackNumber: block.trackNumber, timestampMs: block.timestampMs,
    durationMs: block.durationMs ?? null, data: Buffer.from(block.data).toString('base64'),
    additions: block.additions === null ? null : Buffer.from(block.additions).toString('base64')
  };
}
function decode(value: unknown, track: number): SubtitleBlock {
  if (!value || typeof value !== 'object') throw new SafeError('checkpoint_invalid');
  const block = value as SavedBlock;
  if (block.trackNumber !== track || !Number.isFinite(block.timestampMs) || block.timestampMs < 0 ||
      block.durationMs !== null && (!Number.isFinite(block.durationMs) || block.durationMs < 0)) throw new SafeError('checkpoint_invalid');
  function bytes(input: unknown): Uint8Array {
    if (typeof input !== 'string' || input.length > MAX_PAYLOAD_BYTES * 2) throw new SafeError('checkpoint_invalid');
    const buffer = Buffer.from(input, 'base64');
    if (buffer.toString('base64') !== input) throw new SafeError('checkpoint_invalid');
    return buffer;
  }
  return { trackNumber: block.trackNumber, timestampMs: block.timestampMs, durationMs: block.durationMs ?? undefined,
    data: bytes(block.data), additions: block.additions === null ? null : bytes(block.additions) };
}

export class SubtitleCheckpoint {
  private readonly rows = new Map<number, SubtitleBlock[]>();
  private payloadBytes = 0;
  private writing: Promise<void> = Promise.resolve();
  private readonly identityKey: string;
  readonly path: string;
  private constructor(private readonly config: Config, identity: string, readonly total: number, private readonly track: number) {
    const key = createHmac('sha256', config.token).update('checkpoint-id\0' + identity).digest('hex');
    this.identityKey = key;
    this.path = join(config.cacheDirectory, 'checkpoints', key + '.json');
  }
  static async load(config: Config, identity: string, total: number, track: number): Promise<SubtitleCheckpoint> {
    if (!Number.isInteger(total) || total < 1 || total > 3000) throw new SafeError('checkpoint_invalid');
    const checkpoint = new SubtitleCheckpoint(config, identity, total, track);
    let handle;
    try { handle = await open(checkpoint.path, 'r'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return checkpoint; throw error; }
    try {
      if ((await handle.stat()).size > MAX_CHECKPOINT_BYTES) throw new SafeError('checkpoint_invalid');
      const envelope: unknown = JSON.parse(await handle.readFile('utf8'));
      if (!envelope || typeof envelope !== 'object') throw new SafeError('checkpoint_invalid');
      const { payload, signature } = envelope as { payload: unknown; signature: unknown };
      if (typeof payload !== 'string' || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) throw new SafeError('checkpoint_invalid');
      const expected = checkpoint.signature(payload);
      if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) throw new SafeError('checkpoint_invalid');
      const saved = JSON.parse(payload) as { version: number; total: number; track: number; rows: unknown };
      if (saved.version !== 1 || saved.total !== total || saved.track !== track || !Array.isArray(saved.rows) || saved.rows.length > total) throw new SafeError('checkpoint_invalid');
      for (const row of saved.rows) {
        if (!row || !Number.isInteger(row.index) || row.index < 0 || row.index >= total || checkpoint.rows.has(row.index) || !Array.isArray(row.blocks) || row.blocks.length < 1 || row.blocks.length > 8) throw new SafeError('checkpoint_invalid');
        checkpoint.put(row.index, row.blocks.map((block: unknown) => decode(block, track)));
      }
      return checkpoint;
    } catch (error) {
      if (error instanceof SafeError) throw error;
      throw new SafeError('checkpoint_invalid');
    } finally { await handle.close(); }
  }
  get completed(): number { return this.rows.size; }
  get key(): string { return this.identityKey; }
  prefixBlocks(): SubtitleBlock[] {
    const blocks: SubtitleBlock[] = [];
    for (let index = 0; index < this.total; index++) {
      const row = this.rows.get(index);
      if (!row) break;
      blocks.push(...row);
    }
    return blocks.sort((a, b) => a.timestampMs - b.timestampMs);
  }
  get(index: number): SubtitleBlock[] | undefined { return this.rows.get(index); }
  put(index: number, blocks: SubtitleBlock[]): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.total || blocks.length < 1 || blocks.length > 8) throw new SafeError('subtitle_block_missing');
    if (this.rows.has(index)) return;
    const validated = blocks.map(block => decode(encode(block), this.track));
    const length = validated.reduce((sum, block) => sum + block.data.byteLength + (block.additions?.byteLength || 0), 0);
    if (this.payloadBytes + length > MAX_PAYLOAD_BYTES) throw new SafeError('subtitle_payload_budget');
    this.payloadBytes += length;
    this.rows.set(index, validated);
  }
  blocks(): SubtitleBlock[] {
    if (this.completed !== this.total) throw new SafeError('subtitle_incomplete');
    return [...this.rows.entries()].sort((a, b) => a[0] - b[0]).flatMap(([, blocks]) => blocks);
  }
  save(): Promise<void> {
    const payload = JSON.stringify({ version: 1, total: this.total, track: this.track,
      rows: [...this.rows.entries()].map(([index, blocks]) => ({ index, blocks: blocks.map(encode) })) });
    const data = JSON.stringify({ payload, signature: this.signature(payload) });
    if (Buffer.byteLength(data) > MAX_CHECKPOINT_BYTES) return Promise.reject(new SafeError('checkpoint_budget'));
    this.writing = this.writing.then(async () => {
      await mkdir(join(this.config.cacheDirectory, 'checkpoints'), { recursive: true });
      const temporary = this.path + '.' + randomUUID() + '.part';
      await writeFile(temporary, data, { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.path);
    });
    return this.writing;
  }
  private signature(payload: string): string {
    return createHmac('sha256', this.config.token).update('checkpoint-content\0' + this.identityKey + '\0' + payload).digest('hex');
  }
}

export async function discardCompletedCheckpoint(config: Config, key: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new SafeError('checkpoint_invalid');
  await unlink(join(config.cacheDirectory, 'checkpoints', key + '.json')).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
}
