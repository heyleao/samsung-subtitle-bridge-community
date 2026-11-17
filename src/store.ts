import { createHmac } from 'node:crypto';
import { mkdir, open, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverTracks, extractTrack } from './extractor.js';
import { Engine } from './engine.js';
import { trackTicket, verifyTicket } from './identity.js';
import { playableSrt as cleanSrt } from './srt.js';
import type { Config, MediaFile, SubtitleTrack } from './types.js';
import { SafeError } from './types.js';

export class SubtitleStore {
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly catalogs = new Map<string, Promise<SubtitleTrack[]>>();
  private readonly cache = new Map<string, string>();
  private readonly reading = new Map<string, Promise<string | null>>();
  private readonly previews = new Map<string, { promise: Promise<string>; resolve: (text: string) => void }>();
  private cacheBytes = 0;
  private discovering = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly engine: Engine;
  readonly metrics = { cacheHits: 0, coldJobs: 0, mergedJobs: 0, rejectedJobs: 0, discoveryHits: 0 };
  public lastJob: { status: string; mediaKey?: string; subtitleKey?: string; completed?: number; total?: number; cues?: number; bytes?: number; requests?: number; error?: string; elapsedMs?: number; language?: string; source?: 'sidecar' | 'mkv'; sidecarFallback?: boolean } | null = null;
  constructor(private readonly config: Config, private readonly operations = { discover: discoverTracks, extract: extractTrack }) { this.engine = new Engine(config.engineUrl); }
  key(file: MediaFile): string { return createHmac('sha256', this.config.token).update(JSON.stringify([file.engine, file.index, file.size])).digest('hex'); }
  async tracks(file: MediaFile): Promise<SubtitleTrack[]> {
    const key = this.key(file);
    const existing = this.catalogs.get(key);
    if (existing) { this.metrics.discoveryHits++; return existing; }
    if (this.discovering >= 2) throw new SafeError('discovery_busy');
    this.discovering++;
    const task = this.operations.discover(file, this.config).finally(() => { this.discovering--; });
    this.catalogs.set(key, task);
    void task.catch(() => { this.catalogs.delete(key); });
    if (this.catalogs.size > 32) this.catalogs.delete(this.catalogs.keys().next().value!);
    return task;
  }
  private remember(key: string, text: string) {
    if (this.cache.has(key)) this.cacheBytes -= Buffer.byteLength(this.cache.get(key)!);
    this.cache.delete(key); this.cache.set(key, text); this.cacheBytes += Buffer.byteLength(text);
    while (this.cacheBytes > 16 * 1024 * 1024 || this.cache.size > 64) {
      const old = this.cache.keys().next().value!;
      this.cacheBytes -= Buffer.byteLength(this.cache.get(old)!); this.cache.delete(old);
    }
  }
  async read(key: string): Promise<string | null> {
    if (!/^[a-f0-9]{64}$/.test(key)) return null;
    const cached = this.cache.get(key);
    if (cached !== undefined) { this.metrics.cacheHits++; return cached; }
    const reading = this.reading.get(key);
    if (reading) return reading;
    if (this.reading.size >= 64) throw new SafeError('cache_busy');
    const task = (async () => {
      let handle;
      try {
        handle = await open(join(this.config.cacheDirectory, `${key}.srt`), 'r');
        if ((await handle.stat()).size > 4 * 1024 * 1024) throw new SafeError('subtitle_cache_budget');
        const text = cleanSrt(await handle.readFile('utf8'));
        if (!text.includes(' --> ')) throw new SafeError('invalid_cached_subtitle');
        this.remember(key, text);
        return text;
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
      finally { await handle?.close(); }
    })().finally(() => { this.reading.delete(key); });
    this.reading.set(key, task);
    return task;
  }
  async wait(key: string, ticket?: string): Promise<string | null> {
    const identity = ticket ? verifyTicket(key, ticket, this.config) : undefined;
    if (identity?.version === 1) {
      const current = trackTicket({ ...identity, filename: '', selected: false }, identity.track, this.config);
      return this.wait(current.key, current.ticket);
    }
    if (!identity) {
      const files = await this.engine.files();
      const file = files.find(f => this.key(f) === key);
      if (!file) return null;
      const tracks = await this.tracks(file);
      const preferred = tracks.find(t => t.lang === 'por' && /Brasil/.test(t.label)) || tracks.find(t => t.lang === 'por');
      if (!preferred) return null;
      const current = trackTicket(file, preferred, this.config);
      return this.wait(current.key, current.ticket);
    }
    const cached = await this.read(key);
    if (cached !== null) return cached;
    const pending = this.inFlight.get(key);
    if (pending) { this.metrics.mergedJobs++; await pending; return this.read(key); }
    const files = await this.engine.files();
    const file = identity ? files.find(f => f.engine === identity.engine && f.index === identity.index && f.size === identity.size) : files.find(f => this.key(f) === key);
    if (!file) { if (!identity) return null; throw new SafeError('media_not_available'); }
    await this.prepare(file, identity?.track);
    return this.read(key);
  }
  async waitPreview(key: string, ticket: string): Promise<string | null> {
    const identity = verifyTicket(key, ticket, this.config);
    if (identity.version === 1) {
      const current = trackTicket({ ...identity, filename: '', selected: false }, identity.track, this.config);
      return this.waitPreview(current.key, current.ticket);
    }
    const complete = await this.read(key);
    if (complete !== null) return complete;
    const previous = await this.readPreview(key);
    if (previous !== null) { void this.wait(key, ticket).catch(() => {}); return previous; }
    let preview = this.previews.get(key);
    if (!preview) {
      let resolve!: (text: string) => void;
      const promise = new Promise<string>(done => { resolve = done; });
      preview = { promise, resolve }; this.previews.set(key, preview);
    }
    const full = this.wait(key, ticket);
    const owned = preview;
    void full.catch(() => {}).finally(() => { if (this.previews.get(key) === owned) this.previews.delete(key); });
    return Promise.race([preview.promise, full]);
  }
  private async readPreview(key: string): Promise<string | null> {
    const cached = this.cache.get('preview:' + key);
    if (cached !== undefined) return cached;
    let handle;
    try {
      handle = await open(join(this.config.cacheDirectory, key + '.preview.srt'), 'r');
      if ((await handle.stat()).size > 4 * 1024 * 1024) throw new SafeError('subtitle_cache_budget');
      const text = cleanSrt(await handle.readFile('utf8'));
      if (!text.includes(' --> ')) throw new SafeError('invalid_cached_subtitle');
      this.remember('preview:' + key, text); return text;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    finally { await handle?.close(); }
  }
  async prepare(file: MediaFile, track?: SubtitleTrack): Promise<string> {
    const key = track ? trackTicket(file, track, this.config).key : this.key(file);
    if (await this.read(key) !== null) return key;
    const existing = this.inFlight.get(key);
    if (existing) { this.metrics.mergedJobs++; return existing; }
    if (this.inFlight.size >= 3) { this.metrics.rejectedJobs++; throw new SafeError('extraction_queue_full'); }
    const task = this.queue.catch(() => {}).then(async () => {
      if (await this.read(key) !== null) return key;
      this.metrics.coldJobs++;
      const identity = { mediaKey: this.key(file), subtitleKey: key };
      this.lastJob = { status: 'extracting', ...identity, language: track?.lang };
      try {
        const result = await this.operations.extract(file, this.config, track, (completed, total) => { this.lastJob = { status: 'extracting', ...identity, completed, total, language: track?.lang }; }, async text => {
          await this.save(key, text, true);
          this.previews.get(key)?.resolve(text);
        });
        await this.save(key, result.text);
        this.lastJob = { status: 'ready', ...identity, cues: result.cues, ...result.reads, elapsedMs: result.elapsedMs, language: track?.lang, source: result.source || 'mkv', sidecarFallback: result.sidecarFallback };
        return key;
      } catch (error) {
        this.lastJob = { status: 'failed', ...identity, error: error instanceof SafeError ? error.code : 'extraction_failed', language: track?.lang };
        throw error;
      }
    });
    const tracked = task.finally(() => this.inFlight.delete(key));
    this.queue = tracked; this.inFlight.set(key, tracked);
    return tracked;
  }
  private async save(key: string, text: string, preview = false) {
    text = cleanSrt(text);
    await mkdir(this.config.cacheDirectory, { recursive: true });
    const path = join(this.config.cacheDirectory, `${key}${preview ? '.preview' : ''}.srt`);
    await writeFile(path + '.part', text, { mode: 0o600 });
    await rename(path + '.part', path);
    this.remember((preview ? 'preview:' : '') + key, text);
  }
}
