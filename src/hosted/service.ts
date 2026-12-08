import { createHash } from 'node:crypto';
import { Engine } from '../engine.js';
import { discoverTracks, extractTrack } from '../extractor.js';
import { trackTicket } from '../identity.js';
import { discardCompletedCheckpoint } from '../checkpoint.js';
import { FairQueue } from './queue.js';
import { hostedSrt } from './srt.js';
import { HostedState, errorCode, type ErrorPhase, type Installation, type Metric } from './state.js';
import { SafeError, type Config, type MediaFile, type SubtitleExtra, type SubtitleTrack } from '../types.js';

type Catalog = { file: MediaFile; tracks: SubtitleTrack[]; request?: MediaRequest };
/** A shared job's failure is recorded once, by the phase that raised it, not again by merged waiters. */
const recordedFailures = new WeakSet<object>();
export function verifiedCacheAlias(extra: SubtitleExtra): string | undefined {
  if (!extra.filename || extra.filename.length > 1024 || !extra.filename.toLowerCase().endsWith('.mkv') || /[\x00-\x1f]/.test(extra.filename) ||
      !/^\d{1,12}$/.test(extra.videoSize || '') || Number(extra.videoSize) < 131072 || Number(extra.videoSize) > 32 * 1024 ** 3 || !/^[a-f0-9]{16}$/i.test(extra.videoHash || '')) return;
  return createHash('sha256').update(JSON.stringify(['verified-original-caption-v1', extra.filename.normalize('NFC'), extra.videoSize, extra.videoHash!.toLowerCase()])).digest('hex');
}
export type MediaRequest = { type: string; id: string; extra: SubtitleExtra };
type Operations = { resolve: (request: MediaRequest) => Promise<MediaFile>; discover: typeof discoverTracks; extract: typeof extractTrack; release?: () => Promise<void>; downloadedBytes?: () => Promise<number | null> };
export function requestKey(request: MediaRequest): string {
  const { type, id, extra } = request;
  if (!['movie', 'series'].includes(type) || !/^(tt\d{1,12}(?::\d{1,4}:\d{1,4})?|kitsu:\d{1,12}(?::\d{1,4})?)$/.test(id)) throw new SafeError('unsupported_media_id');
  if (typeof extra.filename !== 'string' || !extra.filename.toLowerCase().endsWith('.mkv') || extra.filename.length > 1024 || /[\x00-\x1f]/.test(extra.filename)) throw new SafeError('exact_mkv_filename_required');
  if (extra.videoSize !== undefined && (!/^\d{1,12}$/.test(extra.videoSize) || Number(extra.videoSize) < 1 || Number(extra.videoSize) > 32 * 1024 ** 3)) throw new SafeError('invalid_video_size');
  if (extra.videoHash !== undefined && !/^[a-f\d]{16}$/i.test(extra.videoHash)) throw new SafeError('invalid_video_hash');
  return createHash('sha256').update(JSON.stringify([type, id, extra.filename.normalize('NFC'), extra.videoSize || null, extra.videoHash?.toLowerCase() || null])).digest('hex');
}

/** A 1.5 GiB segment each: enough for 8 GiB files with headroom for re-downloaded edge pieces. */
const MAX_SEGMENTS = 8;

export class HostedService {
  readonly queue = new FairQueue();
  private readonly engine: Engine;
  private readonly operations: Operations;
  private readonly requests = new Map<string, MediaRequest>();
  private timer: NodeJS.Timeout;
  private lastJob: { status: string; language?: string; completed?: number; total?: number; segment?: number; error?: string; source?: 'sidecar' | 'mkv'; sidecarFallback?: boolean } | null = null;
  private lastCatalog: { status: string; hasVideoHash: boolean; hasVideoSize: boolean; error?: string } | null = null;
  readonly metrics = { catalogsCached: 0, captionsCached: 0, cleanupRuns: 0, cleanupErrors: 0, removedFiles: 0, removedBytes: 0 };
  constructor(readonly config: Config, readonly state: HostedState, operations?: Operations) {
    if (config.engineMode !== 'torrent' || new URL(config.engineUrl).origin !== 'http://127.0.0.1:11470') throw new SafeError('independent_loopback_engine_required');
    this.engine = new Engine(config.engineUrl, fetch, 'torrent');
    this.operations = operations || { resolve: r => this.engine.resolve(r.extra, r), discover: discoverTracks, extract: extractTrack, release: () => this.engine.release(), downloadedBytes: () => this.engine.downloadedBytes() };
    this.timer = setInterval(() => { void this.housekeep(); }, 60000); this.timer.unref();
  }
  async housekeep() {
    try { const result = await this.state.sweep(); this.metrics.cleanupRuns++; this.metrics.removedFiles += result.removed; this.metrics.removedBytes += result.bytes; }
    catch { this.metrics.cleanupErrors++; }
  }
  private fail(user: Installation, metric: Metric, started: number, phase: ErrorPhase, error: unknown) {
    if (typeof error === 'object' && error !== null) { if (recordedFailures.has(error)) return; recordedFailures.add(error); }
    try { this.state.record(user.id, metric, performance.now() - started, { phase, code: errorCode(error) }); } catch { /* Telemetry must never mask the original failure. */ }
  }
  /** In-flight ranges of an aborted segment settle within the adapter's stream timeout. */
  private async releaseWhenIdle() {
    for (let attempt = 0; ; attempt++) {
      try { return await this.operations.release!(); }
      catch (error) { if (attempt >= 24) throw new SafeError('segment_release_failed'); await new Promise(yes => setTimeout(yes, this.segmentRetryMs)); }
    }
  }
  segmentRetryMs = 1000;
  private remember(key: string, request: MediaRequest) {
    this.requests.delete(key); this.requests.set(key, request);
    if (this.requests.size > 2000) this.requests.delete(this.requests.keys().next().value!);
  }
  async subtitles(user: Installation, request: MediaRequest, token: string) {
    const received = performance.now();
    let key: string;
    try { key = requestKey(request); } catch (error) { this.fail(user, 'catalog_error', received, 'request', error); throw error; }
    request = { type: request.type, id: request.id, extra: {
      filename: request.extra.filename,
      ...(request.extra.videoSize === undefined ? {} : { videoSize: request.extra.videoSize }),
      ...(request.extra.videoHash === undefined ? {} : { videoHash: request.extra.videoHash }),
    } };
    this.remember(key, request);
    let catalog = this.state.catalog<Catalog>(key);
    // Only the private verified-cache importer writes this namespace; public requests never seed it.
    if (!catalog) {
      const alias = verifiedCacheAlias(request.extra);
      const seed = alias ? this.state.catalog<{ kind: string; videoHash: string; catalog: Catalog }>(alias) : undefined;
      const file = seed?.catalog?.file, tracks = seed?.catalog?.tracks;
      if (seed?.kind === 'verified-original-caption-v1' && seed.videoHash === request.extra.videoHash!.toLowerCase() &&
          file && typeof file.filename === 'string' && file.filename.normalize('NFC') === request.extra.filename!.normalize('NFC') && String(file.size) === request.extra.videoSize &&
          /^[a-f0-9]{40}$/.test(file.engine) && Number.isInteger(file.index) && file.index >= 0 && file.index <= 4095 &&
          Array.isArray(tracks) && tracks.length > 0 && tracks.length <= 32 && tracks.every(t => t && Number.isInteger(t.number) && t.number > 0 &&
            ['S_TEXT/ASS', 'S_TEXT/SSA', 'S_TEXT/UTF8', 'S_TEXT/WEBVTT'].includes(t.codec) && /^[a-f0-9]{64}$/.test(t.fingerprint) && /^[a-z]{3}$/.test(t.lang) && typeof t.label === 'string' && t.label.length <= 200)) {
        catalog = seed.catalog; this.state.saveCatalog(key, catalog);
      }
    }
    if (catalog) {
      if (catalog.request && requestKey(catalog.request) !== key) throw new SafeError('catalog_context_mismatch');
      if (!catalog.request) { catalog = { ...catalog, request }; this.state.saveCatalog(key, catalog); }
      this.metrics.catalogsCached++; this.state.record(user.id, 'catalog_hit');
    }
    else {
      const submitted = performance.now();
      catalog = await this.queue.submit(user.id, 'catalog:' + key, async () => {
        let phase: ErrorPhase = 'limit';
        this.state.record(user.id, 'queue_wait', performance.now() - submitted);
        const cached = this.state.catalog<Catalog>(key);
        if (cached) return cached;
        const started = performance.now();
        const identity = { hasVideoHash: !!request.extra.videoHash, hasVideoSize: !!request.extra.videoSize };
        this.lastCatalog = { status: 'resolving', ...identity };
        try {
          this.state.consume(user.id, 'cold', 6, 3600000);
          phase = 'resolve';
          const resolving = performance.now();
          const file = await this.operations.resolve(request);
          this.state.record(user.id, 'resolve', performance.now() - resolving);
          this.lastCatalog = { status: 'discovering', ...identity }; phase = 'discover';
          const discovering = performance.now();
          const tracks = await this.operations.discover(file, this.config);
          this.state.record(user.id, 'discover', performance.now() - discovering);
          const result = { file, tracks, request };
          this.state.saveCatalog(key, result);
          this.state.record(user.id, 'catalog_cold', performance.now() - started);
          // Without the client's hash, a source shared by several torrents was matched by exact name and size only.
          if (!request.extra.videoHash) this.state.record(user.id, 'catalog_without_hash');
          this.lastCatalog = { status: 'ready', ...identity }; return result;
        } catch (error) {
          this.fail(user, 'catalog_error', started, phase, error);
          this.lastCatalog = { status: 'failed', ...identity, error: error instanceof SafeError ? error.code : 'catalog_unavailable' };
          throw error;
        }
      }).catch(error => { this.fail(user, 'catalog_error', submitted, 'queue', error); throw error; });
    }
    const preferred = new Set(user.languages);
    const tracks = preferred.has('all') ? catalog.tracks : [...catalog.tracks].sort((a, b) => Number(preferred.has(b.lang)) - Number(preferred.has(a.lang)));
    const subtitles = tracks.map(track => {
      const caption = trackTicket(catalog!.file, track, this.config).key;
      this.state.grant(user.id, caption);
      const full = { id: `ssb-${track.lang}-${caption}`, lang: track.lang, label: 'Hospedado: ' + track.label + ' - Completa', url: new URL(`/${token}/subtitle/${key}/${caption}.srt`, this.config.publicBaseUrl).toString() };
      return full;
    });
    return { subtitles, cacheMaxAge: 0 };
  }
  private async prepare(user: Installation, catalogKey: string, catalog: Catalog, track: SubtitleTrack): Promise<string> {
    const key = trackTicket(catalog.file, track, this.config).key;
    const cached = await this.state.read(key);
    if (cached !== null) { this.metrics.captionsCached++; this.state.record(user.id, 'caption_hit'); return cached; }
    const submitted = performance.now();
    return this.queue.submit(user.id, 'caption:' + key, async () => {
      this.state.record(user.id, 'queue_wait', performance.now() - submitted);
      const cached = await this.state.read(key);
      if (cached !== null) return cached;
      const release = this.state.pin(key), releaseWork = this.state.pinWork();
      this.lastJob = { status: 'resolving', language: track.lang };
      const started = performance.now();
      let phase: ErrorPhase = 'request';
      try {
        const request = this.requests.get(catalogKey) || catalog.request;
        if (!request) throw new SafeError('reopen_episode_required');
        if (requestKey(request) !== catalogKey) throw new SafeError('catalog_context_mismatch');
        phase = 'limit';
        this.state.consume(user.id, 'extractions', 6, 3600000);
        const resolveSource = async () => {
          phase = 'resolve';
          const file = await this.operations.resolve(request);
          if (file.engine !== catalog.file.engine || file.index !== catalog.file.index || file.size !== catalog.file.size) throw new SafeError('source_identity_changed');
          return file;
        };
        let file = await resolveSource();
        this.lastJob = { status: 'extracting', language: track.lang, completed: 0 }; phase = 'extract';
        const extracting = performance.now();
        let downloaded: number | null = 0, progressed = 0, segment = 1;
        const counter = async () => this.operations.downloadedBytes ? await this.operations.downloadedBytes().catch(() => null) : null;
        let result: Awaited<ReturnType<Operations['extract']>>;
        for (;;) {
          const before = await counter(), mark = progressed;
          // Read the torrent counter before release() retires the torrent and resets it.
          const count = async () => { const after = await counter(); downloaded = downloaded !== null && before !== null && after !== null && after >= before ? downloaded + after - before : null; };
          try {
            result = await this.operations.extract(file, { ...this.config, subtitleReaders: 12 }, track, (completed, total) => { progressed = completed; this.lastJob = { status: 'extracting', language: track.lang, completed, total, segment }; }, text => this.state.put(key, text, 'preview'));
            await count(); break;
          } catch (error) {
            // The piece cache filled before the track finished: the checkpoint keeps every
            // validated block, so drop this torrent's pieces and resume from the next block.
            if (!(error instanceof SafeError && error.code === 'segment_budget')) throw error;
            await count();
            if (progressed <= mark) throw new SafeError('segment_no_progress');
            if (segment >= MAX_SEGMENTS || !this.operations.release) throw new SafeError('segment_limit');
            segment++;
            this.lastJob = { status: 'segmenting', language: track.lang, completed: progressed, segment };
            await this.releaseWhenIdle();
            file = await resolveSource(); phase = 'extract';
          }
        }
        const text = hostedSrt(result.text);
        await this.state.put(key, text);
        if (await this.state.read(key) !== text) throw new SafeError('cache_verification_failed');
        if (result.checkpointKey) await discardCompletedCheckpoint(this.config, result.checkpointKey).catch(() => { this.metrics.cleanupErrors++; });
        if (!this.queue.status.queued) await this.operations.release?.().catch(() => { this.metrics.cleanupErrors++; });
        this.lastJob = { status: 'ready', language: track.lang, completed: result.cues, segment, source: result.source || 'mkv', sidecarFallback: result.sidecarFallback };
        this.state.record(user.id, 'extract', performance.now() - started);
        try {
          this.state.recordExtraction({ fileBytes: file.size, rangeBytes: result.reads.bytes, requests: result.reads.requests, cues: result.cues, elapsedMs: performance.now() - extracting, source: result.source || 'mkv', downloadedBytes: downloaded, segments: segment });
        } catch { this.metrics.cleanupErrors++; }
        return text;
      } catch (error) {
        this.fail(user, 'extract_error', started, phase, error);
        this.lastJob = { status: 'failed', language: track.lang, error: error instanceof SafeError ? error.code : 'extraction_failed' }; throw error;
      } finally { release(); releaseWork(); await this.housekeep(); }
    }).catch(error => { this.fail(user, 'extract_error', submitted, 'queue', error); throw error; });
  }
  async caption(user: Installation, catalogKey: string, key: string, preview = false): Promise<string | null> {
    if (!/^[a-f0-9]{64}$/.test(catalogKey) || !/^[a-f0-9]{64}$/.test(key) || !this.state.permitted(user.id, key)) throw new SafeError('caption_not_authorized');
    const cached = await this.state.read(key);
    if (cached !== null) { this.metrics.captionsCached++; this.state.record(user.id, 'caption_hit'); return cached; }
    if (preview) return this.state.read(key, 'preview');
    const catalog = this.state.catalog<Catalog>(catalogKey);
    if (!catalog) throw new SafeError('reopen_episode_required');
    const track = catalog.tracks.find(t => trackTicket(catalog.file, t, this.config).key === key);
    if (!track) throw new SafeError('caption_not_authorized');
    return this.prepare(user, catalogKey, catalog, track);
  }
  status() { return { queue: this.queue.status, cache: this.state.stats(), lastJob: this.lastJob, lastCatalog: this.lastCatalog, telemetry: this.state.telemetry(), ...this.metrics }; }
  async close() { clearInterval(this.timer); await this.queue.close(); await this.housekeep(); this.state.close(); }
}
