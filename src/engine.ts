import type { MediaFile, SubtitleExtra } from './types.js';
import { SafeError } from './types.js';
import { setTimeout as delay } from 'node:timers/promises';
import { sameTorrentTextFiles } from './sidecars.js';
import { sourceSearch, type SourceSearch } from './source-search.js';

export async function boundedBody(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) throw new SafeError('empty_response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.length;
      if (total > limit) throw new SafeError('response_budget');
      chunks.push(part.value);
    }
  } catch (error) { await reader.cancel(); throw error; }
  finally { reader.releaseLock(); }
  return Buffer.concat(chunks, total);
}

export function parseFiles(data: unknown): MediaFile[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SafeError('invalid_engine_metadata');
  const files: MediaFile[] = [];
  for (const [engine, value] of Object.entries(data)) {
    if (!/^[a-f0-9]{40}$/.test(engine) || !value || typeof value !== 'object') continue;
    const entry = value as { files?: unknown; selections?: unknown; pieceLength?: unknown; swarmPaused?: unknown };
    if (!Array.isArray(entry.files)) continue;
    const selections = Array.isArray(entry.selections) ? entry.selections.filter(s => s && Number.isSafeInteger(s.from) && s.from >= 0 && s.priority > 0) : [];
    const pieceLength = typeof entry.pieceLength === 'number' && Number.isSafeInteger(entry.pieceLength) && entry.pieceLength > 0 ? entry.pieceLength : 524288;
    for (const [index, file] of entry.files.entries()) {
      if (!file || typeof file.name !== 'string' || file.name.length > 1024 || !file.name.toLowerCase().endsWith('.mkv') || !Number.isSafeInteger(file.length) || file.length <= 0 || !Number.isSafeInteger(file.offset) || file.offset < 0) continue;
      files.push({ engine, index, filename: file.name, size: file.length, paused: entry.swarmPaused === true, selected: selections.some(s => file.offset <= s.from * pieceLength && s.from * pieceLength < file.offset + file.length) });
      if (files.length > 10000) throw new SafeError('engine_inventory_budget');
    }
  }
  return files;
}

export function mediaUrl(engineUrl: string, file: Pick<MediaFile, 'engine' | 'index' | 'filename'>): string {
  if (!/^[a-f0-9]{40}$/.test(file.engine) || !Number.isSafeInteger(file.index) || file.index < 0) throw new SafeError('invalid_media_identity');
  return new URL(`/${file.engine}/${file.index}/${encodeURIComponent(file.filename)}`, engineUrl).toString();
}

export function chooseFile(files: MediaFile[], extra: SubtitleExtra): MediaFile {
  if (!extra.filename || extra.filename.length > 1024) throw new SafeError('file_identity_needed');
  const filename = extra.filename.normalize('NFC');
  const size = extra.videoSize === undefined ? null : Number(extra.videoSize);
  if (size !== null && (!Number.isSafeInteger(size) || size <= 0)) throw new SafeError('invalid_file_size');
  const matches = files.filter(f => f.filename.normalize('NFC') === filename && (size === null || f.size === size));
  if (!matches.length) throw new SafeError('file_not_found');
  if (matches.length !== 1) throw new SafeError('ambiguous_file');
  return matches[0]!;
}

export class Engine {
  private inventory?: { until: number; value: MediaFile[] };
  private loading?: Promise<MediaFile[]>;
  private readonly hashes = new Map<string, Promise<string>>();
  private hashing = 0;
  constructor(public readonly url: string, private readonly fetcher: typeof fetch = fetch, private readonly mode: 'stremio' | 'torrent' = 'stremio') {}
  async textFiles(media: MediaFile) {
    const response = await this.fetcher(new URL('/stats.json', this.url), { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.ok) { await response.body?.cancel(); throw new SafeError('sidecar_inventory_unavailable'); }
    return sameTorrentTextFiles(JSON.parse(Buffer.from(await boundedBody(response, 2 * 1024 * 1024)).toString('utf8')), media);
  }
  /** Torrent-wide verified download counter of the dedicated engine; null when unavailable. */
  async downloadedBytes(): Promise<number | null> {
    if (this.mode !== 'torrent') return null;
    try {
      const response = await this.fetcher(new URL('/metrics', this.url), { redirect: 'error', signal: AbortSignal.timeout(3000) });
      if (!response.ok) { await response.body?.cancel(); return null; }
      const value = Number(JSON.parse(Buffer.from(await boundedBody(response, 64 * 1024)).toString('utf8'))?.verifiedTorrentBytes);
      return Number.isSafeInteger(value) && value >= 0 ? value : null;
    } catch { return null; }
  }
  async release(): Promise<void> {
    if (this.mode !== 'torrent') return;
    const response = await this.fetcher(new URL('/retire', this.url), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) { await response.body?.cancel(); throw new SafeError('torrent_release_failed'); }
    await response.body?.cancel(); this.inventory = undefined;
  }
  async files(): Promise<MediaFile[]> {
    if (this.inventory && this.inventory.until > Date.now()) return this.inventory.value;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const response = await this.fetcher(new URL('/stats.json', this.url), { redirect: 'error', signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new SafeError('engine_unavailable');
      const value = parseFiles(JSON.parse(Buffer.from(await boundedBody(response, 2 * 1024 * 1024)).toString('utf8')));
      this.inventory = { until: Date.now() + 500, value };
      return value;
    })().finally(() => { this.loading = undefined; });
    return this.loading;
  }
  async resolve(extra: SubtitleExtra, context?: { type: string; id: string; prefer?: string; exclude?: string[]; addons?: string[]; known?: MediaFile }, searched?: (search: SourceSearch) => void): Promise<MediaFile> {
    const report = (value: unknown) => { const search = sourceSearch(value); if (search) searched?.(search); };
    if (this.mode === 'torrent') {
      if (!context) throw new SafeError('media_context_required');
      const response = await this.fetcher(new URL('/resolve', this.url), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(100000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: context.type, id: context.id, extra, ...(context.prefer ? { prefer: context.prefer } : {}), ...(context.exclude?.length ? { exclude: context.exclude } : {}), ...(context.addons?.length ? { addons: context.addons } : {}),
          ...(context.known ? { known: { infoHash: context.known.engine, fileIdx: context.known.index, filename: context.known.filename, size: context.known.size } } : {}) }) });
      if (!response.ok) {
        const known = new Set(['source_provider_unavailable', 'exact_source_not_found', 'ambiguous_source', 'source_identity_mismatch', 'source_fingerprint_mismatch', 'source_verification_timeout', 'media_piece_cache_budget', 'media_too_large_le3g', 'media_too_large_le6g', 'media_too_large_le12g', 'media_too_large_gt12g', 'torrent_metadata_budget', 'torrent_initialization_failed', 'torrent_initialization_timeout', 'torrent_backend_unavailable', 'engine_recovery_required', 'resolution_busy', 'source_swarm_unavailable']);
        let code = 'torrent_source_unavailable';
        try {
          const body = JSON.parse(Buffer.from(await boundedBody(response, 1024)).toString('utf8'));
          if (known.has(body?.error)) code = body.error;
          report(body?.search);
        } catch { /* Keep unexpected upstream diagnostics private. */ }
        throw new SafeError(code);
      }
      const { search, ...inventory } = JSON.parse(Buffer.from(await boundedBody(response, 2 * 1024 * 1024)).toString('utf8'));
      report(search);
      this.inventory = { until: Date.now() + 500, value: parseFiles(inventory) };
    }
    const files = await this.files();
    let original: unknown;
    try { return chooseFile(files, extra); }
    catch (error) {
      if (!(error instanceof SafeError) || !['file_not_found', 'ambiguous_file', 'file_identity_needed'].includes(error.code)) throw error;
      original = error;
    }
    if (!/^[a-f0-9]{16}$/i.test(extra.videoHash || '') || !/^[0-9]+$/.test(extra.videoSize || '')) throw original;
    const size = Number(extra.videoSize);
    if (!Number.isSafeInteger(size) || size < 131072) throw new SafeError('invalid_file_size');
    const candidates = files.filter(file => file.size === size);
    if (candidates.length > 4) throw new SafeError('media_identity_budget');
    const matches: MediaFile[] = [];
    for (const file of candidates) if (await this.fileHash(file) === extra.videoHash!.toLowerCase()) matches.push(file);
    if (matches.length !== 1) throw new SafeError(matches.length ? 'ambiguous_file' : 'file_not_found');
    return matches[0]!;
  }
  private fileHash(file: MediaFile): Promise<string> {
    const key = JSON.stringify([file.engine, file.index, file.size]);
    const existing = this.hashes.get(key);
    if (existing) return existing;
    if (this.hashing >= 2) throw new SafeError('media_identity_busy');
    this.hashing++;
    const task = (async () => {
      const url = mediaUrl(this.url, file);
      const range = createRangeFetch(url, AbortSignal.timeout(15000), this.fetcher);
      const read = async (start: number) => {
        const response = await range.fetch(url, { headers: { Range: `bytes=${start}-${start + 65535}` } });
        if (!response.headers.get('content-range')?.endsWith('/' + file.size)) throw new SafeError('media_size_changed');
        return Buffer.from(await response.arrayBuffer());
      };
      return openSubtitlesHash(await read(0), await read(file.size - 65536), file.size);
    })().finally(() => { this.hashing--; });
    this.hashes.set(key, task);
    void task.catch(() => { this.hashes.delete(key); });
    if (this.hashes.size > 32) this.hashes.delete(this.hashes.keys().next().value!);
    return task;
  }
}

/** OpenSubtitles lookup checksum, not an authenticity or security boundary. */
export function openSubtitlesHash(head: Buffer, tail: Buffer, size: number): string {
  if (head.length !== 65536 || tail.length !== 65536 || !Number.isSafeInteger(size) || size < 131072) throw new SafeError('invalid_hash_input');
  let sum = BigInt(size);
  for (const buffer of [head, tail]) for (let offset = 0; offset < buffer.length; offset += 8) sum += buffer.readBigUInt64LE(offset);
  return BigInt.asUintN(64, sum).toString(16).padStart(16, '0');
}

export function createRangeFetch(expectedUrl: string, signal: AbortSignal, fetcher: typeof fetch = fetch, expectedSize?: number, options: { attempts?: number; timeoutMs?: number } = {}) {
  const attempts = options.attempts ?? 1, timeoutMs = options.timeoutMs ?? 20000;
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 3 || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw new SafeError('invalid_range_policy');
  const stats = { bytes: 0, requests: 0 };
  const guarded: typeof fetch = async (input, init = {}) => {
    const target = input instanceof Request ? input.url : String(input);
    if (target !== expectedUrl || init.method && init.method !== 'GET') throw new SafeError('media_target_refused');
    const match = new Headers(init.headers).get('range')?.match(/^bytes=(\d+)-(\d+)$/);
    if (!match) throw new SafeError('bounded_range_required');
    const start = Number(match[1]), end = Number(match[2]), size = end - start + 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || size < 1 || size > 8 * 1024 * 1024) throw new SafeError('extraction_budget');
    for (let attempt = 0; attempt < attempts; attempt++) {
    signal.throwIfAborted();
    if (stats.bytes + size > 128 * 1024 * 1024 || ++stats.requests > 8000) throw new SafeError('extraction_budget');
    stats.bytes += size;
    try {
      const response = await fetcher(expectedUrl, { ...init, credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
      if (response.status === 507) { await response.body?.cancel(); throw new SafeError('segment_budget'); }
      if (response.status === 503 || response.status === 504 || response.status === 429) {
        await response.body?.cancel();
        throw new SafeError(response.status === 429 ? 'extraction_budget' : 'range_upstream_unavailable');
      }
      const range = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      if (response.status !== 206 || !range || Number(range[1]) !== start || Number(range[2]) > end || Number(range[2]) < start) { await response.body?.cancel(); throw new SafeError('invalid_partial_response'); }
      if (expectedSize !== undefined && Number(range[3]) !== expectedSize) { await response.body?.cancel(); throw new SafeError('media_size_changed'); }
      const bytes = await boundedBody(response, size);
      if (bytes.length !== Number(range[2]) - start + 1) throw new SafeError('truncated_partial_response');
      return new Response(bytes as BodyInit, { status: 206, headers: response.headers });
    } catch (error) {
      signal.throwIfAborted();
      const retryable = error instanceof SafeError
        ? error.code === 'range_upstream_unavailable' || error.code === 'truncated_partial_response'
        : error instanceof Error && ['TypeError', 'TimeoutError', 'AbortError'].includes(error.name);
      if (!retryable) throw error;
      if (attempt + 1 >= attempts) {
        if (attempts === 1) throw error;
        throw new SafeError('range_upstream_unavailable');
      }
      await delay(500 * (attempt + 1), undefined, { signal });
    }
    }
    throw new SafeError('range_upstream_unavailable');
  };
  return { fetch: guarded, stats };
}
