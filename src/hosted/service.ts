import { createHash } from 'node:crypto';
import { Engine } from '../engine.js';
import { discoverTracks, extractTrack, MAX_TEXT_TRACKS, type EmptyReason, type TrackHint } from '../extractor.js';
import { subtitleLanguage, textLanguage } from '../languages.js';
import { trackTicket } from '../identity.js';
import { discardCompletedCheckpoint } from '../checkpoint.js';
import { FairQueue } from './queue.js';
import { hostedSrt } from './srt.js';
import { HostedState, errorCode, type ErrorPhase, type Installation, type Metric } from './state.js';
import { addSearch, type SourceSearch } from '../source-search.js';
import type { AddonVault } from '../stream-addons.js';
import { SafeError, type Config, type MediaFile, type SubtitleExtra, type SubtitleTrack } from '../types.js';

/** viaAddons: found through an installation's own addons, so the default provider may not list it.
 *  viaMetadata: the provider lists it without the file, so extraction opens it directly too.
 *  hints: display-only language/partial info per track number; never part of the caption ticket. */
/** empty: why nothing is listed; until: when a result that may change (an unindexed file) stops being reused. */
type Catalog = { file: MediaFile; tracks: SubtitleTrack[]; request?: MediaRequest; hints?: Record<string, TrackHint>; viaAddons?: boolean; viaMetadata?: boolean; empty?: EmptyReason; until?: number };
/** An MKV without an index is not read again for a few hours: another release may be published under the same name. */
const UNINDEXED_RETRY_MS = 6 * 3600000;
/** Why a listing has nothing in the installation's languages; empty_unclassified for results stored before the reason was. */
export type ListingGap = EmptyReason | 'no_user_language' | 'empty_unclassified';
type SourceHint = { prefer?: string; exclude?: string[]; addons?: string[]; known?: MediaFile };
/** Failures the viewer can act on (pick another source, wait): shown as a one-line subtitle instead of an empty list. */
export /** Kept only so notice URLs from listings cached by older versions still answer; none is listed any more. */
const NOTICES: Record<string, string> = {
  ambiguous_source: 'Este nome de arquivo existe em versões diferentes. Escolha outra fonte. / Ambiguous source, pick another one.',
  exact_mkv_filename_required: 'Só arquivos MKV têm legenda embutida extraível. Escolha uma fonte .mkv. / MKV sources only.',
  exact_source_not_found: 'Fonte não encontrada no provedor de torrents. Escolha outra fonte. / Source not found.',
  media_too_large: 'Arquivo grande demais para extração. Escolha uma fonte menor. / File too large.',
  slow_swarm: 'O torrent desta fonte não está entregando dados agora. Tente outra fonte ou abra de novo em alguns minutos. / Torrent unavailable now.',
  rate_limited: 'Limite por hora atingido. Tente de novo mais tarde. / Hourly limit reached.',
  missing_language: 'Este arquivo não tem legenda embutida no seu idioma. Escolha outra fonte. / No embedded subtitle in your language.',
};
function noticeCode(error: unknown): string | undefined {
  if (!(error instanceof SafeError) && !(error instanceof Error && error.name === 'TimeoutError')) return;
  const code = error instanceof SafeError ? error.code : 'timeout';
  if (code === 'search_rate_limited') return 'rate_limited';
  if (code.startsWith('media_too_large') || code === 'media_piece_cache_budget') return 'media_too_large';
  if (['range_upstream_unavailable', 'truncated_partial_response', 'source_swarm_unavailable', 'timeout', 'extraction_timeout', 'torrent_initialization_timeout', 'source_verification_timeout', 'torrent_backend_unavailable', 'torrent_initialization_failed'].includes(code)) return 'slow_swarm';
  return code in NOTICES ? code : undefined;
}
function deadSwarm(error: unknown) {
  return error instanceof SafeError ? ['range_upstream_unavailable', 'truncated_partial_response'].includes(error.code) : error instanceof Error && error.name === 'TimeoutError';
}
/** Service-wide budget for speculative preparation; never charged to an installation. */
const PREPARE_OWNER = 'service:prepare';
const PREPARE_PER_HOUR = 4;
/** Uncached catalogs per installation; charged once a source was found, once per episode. SSB_SEARCHES_PER_HOUR changes it. */
export const SEARCHES_PER_HOUR = 30;
/** Searches that found no usable source have their own bound: they cost a lookup, not an extraction. */
const FAILED_SEARCHES_PER_HOUR = 12;
/**
 * The TV asks for one episode twice, first with the file name only and seconds later with its size and hash.
 * Both are one search for the hourly limit: the second within this window is not charged again, once.
 */
const EPISODE_CHARGE_MS = 10 * 60000, MAX_EPISODE_CHARGES = 2000;
/** The episode a request is for, whatever else the TV sent with it. */
export function episodeKey(owner: string, request: MediaRequest) {
  return createHash('sha256').update(JSON.stringify([owner, request.type, request.id, request.extra.filename?.normalize('NFC') ?? null])).digest('hex');
}
/** Entries listed to a viewer who chose languages; their languages rank first, so others are cut. */
const MAX_LISTED_TRACKS = 32;
/** For the request log only; never changes the answer. */
export type RequestDiagnostics = { code?: string; tracks?: number; search?: SourceSearch; gap?: ListingGap; hit?: 'name_only_cache_hit' };
/** A shared job's failure is recorded once, by the phase that raised it, not again by merged waiters. */
const recordedFailures = new WeakSet<object>();
export function verifiedCacheAlias(extra: SubtitleExtra): string | undefined {
  if (!extra.filename || extra.filename.length > 1024 || !extra.filename.toLowerCase().endsWith('.mkv') || /[\x00-\x1f]/.test(extra.filename) ||
      !/^\d{1,12}$/.test(extra.videoSize || '') || Number(extra.videoSize) < 131072 || Number(extra.videoSize) > 32 * 1024 ** 3 || !/^[a-f0-9]{16}$/i.test(extra.videoHash || '')) return;
  return createHash('sha256').update(JSON.stringify(['verified-original-caption-v1', extra.filename.normalize('NFC'), extra.videoSize, extra.videoHash!.toLowerCase()])).digest('hex');
}
export type MediaRequest = { type: string; id: string; extra: SubtitleExtra };
type Operations = { resolve: (request: MediaRequest, hint?: SourceHint, searched?: (search: SourceSearch) => void) => Promise<MediaFile>; discover: typeof discoverTracks; extract: typeof extractTrack; release?: () => Promise<void>; downloadedBytes?: () => Promise<number | null> };
/**
 * Catalogs with subtitles made from a request with name, size and hash, by episode and file name.
 * A request with the file name only, which several torrents may share, can then reuse the one that exists.
 */
function nameAliasKey(request: MediaRequest) {
  return 'name-alias-v1:' + createHash('sha256').update(JSON.stringify([request.type, request.id, request.extra.filename?.normalize('NFC') ?? null])).digest('hex');
}
const MAX_NAME_ALIASES = 8;
export function requestKey(request: MediaRequest): string {
  const { type, id, extra } = request;
  if (!['movie', 'series'].includes(type) || !/^(tt\d{1,12}(?::\d{1,4}:\d{1,4})?|kitsu:\d{1,12}(?::\d{1,4})?)$/.test(id)) throw new SafeError('unsupported_media_id');
  // No filename: the client's OpenSubtitles hash and size identify the file instead (the engine verifies them).
  const byHash = extra.filename === undefined && /^\d{1,12}$/.test(extra.videoSize || '') && Number(extra.videoSize) >= 131072 && /^[a-f\d]{16}$/i.test(extra.videoHash || '');
  if (!byHash && (typeof extra.filename !== 'string' || !extra.filename.toLowerCase().endsWith('.mkv') || extra.filename.length > 1024 || /[\x00-\x1f]/.test(extra.filename))) throw new SafeError('exact_mkv_filename_required');
  if (extra.videoSize !== undefined && (!/^\d{1,12}$/.test(extra.videoSize) || Number(extra.videoSize) < 1 || Number(extra.videoSize) > 32 * 1024 ** 3)) throw new SafeError('invalid_video_size');
  if (extra.videoHash !== undefined && !/^[a-f\d]{16}$/i.test(extra.videoHash)) throw new SafeError('invalid_video_hash');
  return createHash('sha256').update(JSON.stringify([type, id, extra.filename?.normalize('NFC') ?? null, extra.videoSize || null, extra.videoHash?.toLowerCase() || null])).digest('hex');
}

/** A 1.5 GiB segment each: enough for 12 GiB files with headroom for re-downloaded edge pieces. */
const MAX_SEGMENTS = 12;

/**
 * List order: the installation's main (first) language always comes first, Brazilian before
 * other Portuguese, complete before forced/signs tracks; then its other languages, then the rest.
 * Array.prototype.sort is stable, so ties keep the file's track order.
 */
function rank(languages: string[], shown: { lang: string; label: string; partial: boolean }) {
  const position = languages.indexOf(shown.lang);
  if (position < 0) return 1000;
  return position * 10 + (shown.partial ? 5 : 0) + (shown.lang === 'por' && !/brasil/i.test(shown.label) ? 1 : 0);
}
/** Language and label shown in Stremio: the tagged language, or a hint for untagged (und) tracks. */
function display(catalog: Catalog, track: SubtitleTrack) {
  const hint = catalog.hints?.[track.number];
  const partial = !!hint?.partial;
  if (track.lang !== 'und' || !hint?.lang) return { lang: track.lang, label: track.label + (partial ? ' (parcial)' : ''), partial };
  return { lang: hint.lang, label: `${subtitleLanguage(hint.lang).label} (detectado) - embarcada #${track.number}` + (partial ? ' (parcial)' : ''), partial };
}

export class HostedService {
  readonly queue = new FairQueue();
  private readonly engine: Engine;
  private readonly operations: Operations;
  private readonly requests = new Map<string, MediaRequest>();
  private timer: NodeJS.Timeout;
  private lastJob: { status: string; language?: string; completed?: number; total?: number; segment?: number; error?: string; source?: 'sidecar' | 'mkv'; sidecarFallback?: boolean } | null = null;
  private lastCatalog: { status: string; hasVideoHash: boolean; hasVideoSize: boolean; error?: string } | null = null;
  /** Episodes charged against the hourly limit recently, and whether their one repeat was used. */
  private charged = new Map<string, { until: number; repeated: boolean }>();
  /** Episode and file names already looked up in catalogs made before the name index. */
  private backfilled = new Set<string>();
  private repeatIsFree(episode: string) {
    const item = this.charged.get(episode);
    if (!item || item.until <= this.state.now() || item.repeated) return false;
    item.repeated = true;
    return true;
  }
  private rememberCharge(episode: string) {
    this.charged.delete(episode);
    this.charged.set(episode, { until: this.state.now() + EPISODE_CHARGE_MS, repeated: false });
    for (const [key, item] of this.charged) {
      if (this.charged.size <= MAX_EPISODE_CHARGES && item.until > this.state.now()) break;
      this.charged.delete(key);
    }
  }
  readonly metrics = { catalogsCached: 0, captionsCached: 0, cleanupRuns: 0, cleanupErrors: 0, removedFiles: 0, removedBytes: 0 };
  constructor(readonly config: Config, readonly state: HostedState, operations?: Operations, readonly vault?: AddonVault) {
    if (config.engineMode !== 'torrent' || new URL(config.engineUrl).origin !== 'http://127.0.0.1:11470') throw new SafeError('independent_loopback_engine_required');
    this.engine = new Engine(config.engineUrl, fetch, 'torrent');
    this.operations = operations || { resolve: (r, hint, searched) => this.engine.resolve(r.extra, { type: r.type, id: r.id, ...hint }, searched), discover: discoverTracks, extract: extractTrack, release: () => this.engine.release(), downloadedBytes: () => this.engine.downloadedBytes() };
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
  /** The installation's own stream addons; none means the default provider. */
  private addonsOf(user: Installation): string[] {
    const sealed = this.vault && this.state.addons(user.id);
    return sealed ? this.vault!.open(user.id, sealed) : [];
  }
  /** Search counts of recent uncached catalogs, so every request merged into one job can log them. */
  private readonly searches = new Map<string, SourceSearch>();
  private rememberSearch(key: string, search: SourceSearch) {
    this.searches.set(key, addSearch(this.searches.get(key), search));
    if (this.searches.size > 64) this.searches.delete(this.searches.keys().next().value!);
  }
  private remember(key: string, request: MediaRequest) {
    this.requests.delete(key); this.requests.set(key, request);
    if (this.requests.size > 2000) this.requests.delete(this.requests.keys().next().value!);
  }
  /** diag receives the failure code and search counts, for the request log only; it never changes the answer. */
  async subtitles(user: Installation, request: MediaRequest, token: string, diag: RequestDiagnostics = {}) {
    try { const result = await this.listing(user, request, token, diag); diag.tracks = result.subtitles.length; return result; }
    catch (error) {
      // Already recorded in telemetry by the phase that failed.
      diag.code = errorCode(error);
      // Not an MKV, or no name and no hash to find it by: nothing to extract, so nothing to list.
      if (error instanceof SafeError && error.code === 'exact_mkv_filename_required') { diag.tracks = 0; return { subtitles: [], cacheMaxAge: 0 }; }
      // Actionable failures list nothing: the TV showed a notice entry as a subtitle that fails to load.
      // The reason stays in diag (the request log) and in telemetry.
      if (!noticeCode(error)) throw error;
      diag.tracks = 0;
      return { subtitles: [], cacheMaxAge: 0 };
    }
  }
  /** The media id (e.g. tt1234567:1:2) of a catalog, for the request log; never names or hashes. */
  mediaId(catalogKey: string): string | undefined {
    try { const id = this.state.catalog<Catalog>(catalogKey)?.request?.id; return typeof id === 'string' && /^(tt\d{1,12}(?::\d{1,4}:\d{1,4})?|kitsu:\d{1,12}(?::\d{1,4})?)$/.test(id) ? id : undefined; }
    catch { return; }
  }
  private notice(user: Installation, token: string, code: string) {
    const lang = user.languages.find(l => l !== 'all') || 'por';
    return { id: `ssb-notice-${code}`, lang, label: 'Hospedado: ' + NOTICES[code]!.split(' / ')[0], url: new URL(`/${token}/notice/${code}.srt`, this.config.publicBaseUrl).toString() };
  }
  private async listing(user: Installation, request: MediaRequest, token: string, diag: RequestDiagnostics) {
    const received = performance.now();
    let key: string;
    try { key = requestKey(request); } catch (error) { this.fail(user, 'catalog_error', received, 'request', error); throw error; }
    request = { type: request.type, id: request.id, extra: {
      ...(request.extra.filename === undefined ? {} : { filename: request.extra.filename }),
      ...(request.extra.videoSize === undefined ? {} : { videoSize: request.extra.videoSize }),
      ...(request.extra.videoHash === undefined ? {} : { videoHash: request.extra.videoHash }),
    } };
    this.remember(key, request);
    let catalog = this.fresh(this.state.catalog<Catalog>(key));
    // File name only: if exactly one catalog with subtitles exists for this episode and name, it is that file's.
    // Nothing new is searched or extracted on a name alone that other torrents may share.
    if (!catalog && request.extra.filename !== undefined && request.extra.videoSize === undefined && request.extra.videoHash === undefined) {
      const alias = this.state.catalog<{ kind: string; keys: string[] }>(nameAliasKey(request));
      let keys = alias?.kind === 'name-alias-v1' && Array.isArray(alias.keys) ? alias.keys.filter(k => typeof k === 'string' && /^[a-f0-9]{64}$/.test(k)) : [];
      // Catalogs made before this index existed: looked up once per episode and name, then indexed.
      if (!alias && !this.backfilled.has(nameAliasKey(request))) {
        this.backfilled.add(nameAliasKey(request));
        if (this.backfilled.size > 2000) this.backfilled.delete(this.backfilled.values().next().value!);
        keys = this.state.catalogEntries().filter(({ value }) => {
          try { const c = JSON.parse(value) as Catalog; return !!c.tracks?.length && c.request?.type === request.type && c.request.id === request.id && !!c.request.extra.videoSize && !!c.request.extra.videoHash && c.request.extra.filename?.normalize('NFC') === request.extra.filename!.normalize('NFC'); }
          catch { return false; }
        }).map(({ key }) => key).slice(0, MAX_NAME_ALIASES);
        if (keys.length) this.state.saveCatalog(nameAliasKey(request), { kind: 'name-alias-v1', keys });
      }
      const found = keys.map(k => ({ k, c: this.fresh(this.state.catalog<Catalog>(k)) }))
        .filter(({ k, c }) => c?.tracks.length && c.request && requestKey(c.request) === k && c.request.type === request.type && c.request.id === request.id
          && c.request.extra.filename?.normalize('NFC') === request.extra.filename!.normalize('NFC'));
      if (found.length === 1) {
        key = found[0]!.k; catalog = found[0]!.c!; request = catalog.request!;
        this.remember(key, request); diag.hit = 'name_only_cache_hit';
      }
    }
    // Only the private verified-cache importer writes this namespace; public requests never seed it.
    if (!catalog) {
      const alias = verifiedCacheAlias(request.extra);
      const seed = alias ? this.state.catalog<{ kind: string; videoHash: string; catalog: Catalog }>(alias) : undefined;
      const file = seed?.catalog?.file, tracks = seed?.catalog?.tracks;
      if (seed?.kind === 'verified-original-caption-v1' && seed.videoHash === request.extra.videoHash!.toLowerCase() &&
          file && typeof file.filename === 'string' && file.filename.normalize('NFC') === request.extra.filename?.normalize('NFC') && String(file.size) === request.extra.videoSize &&
          /^[a-f0-9]{40}$/.test(file.engine) && Number.isInteger(file.index) && file.index >= 0 && file.index <= 4095 &&
          Array.isArray(tracks) && tracks.length > 0 && tracks.length <= MAX_TEXT_TRACKS && tracks.every(t => t && Number.isInteger(t.number) && t.number > 0 &&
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
      this.cancelPreparation();
      const addons = this.addonsOf(user);
      // Installations searching different addons must not share one search's failure.
      const job = 'catalog:' + key + (addons.length ? ':' + createHash('sha256').update(JSON.stringify(addons)).digest('hex') : '');
      // Requests merged into a running job report that job's search; anything older is stale.
      if (!this.queue.has(job)) this.searches.delete(job);
      catalog = await this.queue.submit(user.id, job, async () => {
        let phase: ErrorPhase = 'limit';
        this.state.record(user.id, 'queue_wait', performance.now() - submitted);
        const cached = this.fresh(this.state.catalog<Catalog>(key));
        if (cached) return cached;
        const started = performance.now();
        const identity = { hasVideoHash: !!request.extra.videoHash, hasVideoSize: !!request.extra.videoSize };
        this.lastCatalog = { status: 'resolving', ...identity };
        try {
          const episode = episodeKey(user.id, request), free = this.repeatIsFree(episode);
          // Recorded before the search, so the TV's second request is free even while the first is still running.
          if (!free) { this.state.check(user.id, 'cold', (this.config.searchesPerHour ?? SEARCHES_PER_HOUR), 3600000); this.rememberCharge(episode); }
          try { this.state.check(user.id, 'failed_search', FAILED_SEARCHES_PER_HOUR, 3600000); } catch { throw new SafeError('search_rate_limited'); }
          phase = 'resolve';
          const resolving = performance.now();
          let viaMetadata = false;
          const searched = (search: SourceSearch) => { viaMetadata = !!search.metadata?.matched; this.rememberSearch(job, search); };
          let file: MediaFile;
          try { file = await this.operations.resolve(request, addons.length ? { addons } : undefined, searched); }
          catch (error) { this.state.consume(user.id, 'failed_search', FAILED_SEARCHES_PER_HOUR, 3600000); throw error; }
          // A source was found: from here on (index reads, swarm retries) the request counts, even if it fails.
          if (!free) this.state.consume(user.id, 'cold', (this.config.searchesPerHour ?? SEARCHES_PER_HOUR), 3600000);
          this.state.record(user.id, 'resolve', performance.now() - resolving);
          this.lastCatalog = { status: 'discovering', ...identity }; phase = 'discover';
          const discovering = performance.now();
          // A source whose swarm delivers nothing is skipped for the next equivalent one (same name and size).
          const excluded: string[] = [];
          let discovered;
          for (;;) {
            try { discovered = await this.operations.discover(file, this.config); break; }
            catch (error) {
              if (error instanceof SafeError && error.code === 'indexed_subtitles_required') { discovered = Object.assign([], { empty: 'unindexed' as const }); break; }
              if (!deadSwarm(error) || excluded.length >= 2 || !this.operations.release) throw error;
              excluded.push(file.engine); phase = 'resolve';
              this.state.record(user.id, 'source_retry');
              await this.releaseWhenIdle();
              file = await this.operations.resolve(request, { exclude: excluded, ...(addons.length ? { addons } : {}) }, searched);
              phase = 'discover';
            }
          }
          this.state.record(user.id, 'discover', performance.now() - discovering);
          const hints: Record<string, TrackHint> = {};
          const tracks = discovered.map(({ hint, ...track }) => { if (hint && (hint.lang || hint.partial)) hints[track.number] = hint; return track; });
          const empty = tracks.length ? undefined : discovered.empty ?? 'no_subtitles';
          const result: Catalog = { file, tracks, request, ...(addons.length ? { viaAddons: true } : {}), ...(viaMetadata ? { viaMetadata: true } : {}), ...(Object.keys(hints).length ? { hints } : {}),
            ...(empty ? { empty } : {}), ...(empty === 'unindexed' ? { until: this.state.now() + UNINDEXED_RETRY_MS } : {}) };
          this.state.saveCatalog(key, result);
          if (tracks.length && request.extra.filename !== undefined && request.extra.videoSize && request.extra.videoHash) {
            const alias = this.state.catalog<{ kind: string; keys: string[] }>(nameAliasKey(request));
            const old = alias?.kind === 'name-alias-v1' && Array.isArray(alias.keys) ? alias.keys : [];
            this.state.saveCatalog(nameAliasKey(request), { kind: 'name-alias-v1', keys: [key, ...old.filter(k => k !== key)].slice(0, MAX_NAME_ALIASES) });
          }
          // Nothing will be extracted from this file: drop the torrent now instead of after ten idle minutes.
          if (empty) await this.operations.release?.().catch(() => { this.metrics.cleanupErrors++; });
          this.state.record(user.id, 'catalog_cold', performance.now() - started);
          // Without the client's hash, a source shared by several torrents was matched by exact name and size only.
          if (!request.extra.videoHash) this.state.record(user.id, 'catalog_without_hash');
          this.lastCatalog = { status: 'ready', ...identity }; return result;
        } catch (error) {
          this.fail(user, 'catalog_error', started, phase, error);
          this.lastCatalog = { status: 'failed', ...identity, error: error instanceof SafeError ? error.code : 'catalog_unavailable' };
          throw error;
        }
      }).catch(error => { this.fail(user, 'catalog_error', submitted, 'queue', error); throw error; })
        .finally(() => { diag.search = this.searches.get(job); });
    }
    const preferred = new Set(user.languages);
    const shown = catalog.tracks.map(track => ({ track, ...display(catalog!, track) }));
    const tracks = preferred.has('all') ? shown : [...shown].sort((a, b) => rank(user.languages, a) - rank(user.languages, b)).slice(0, MAX_LISTED_TRACKS);
    const subtitles = tracks.map(({ track, lang, label }) => {
      const caption = trackTicket(catalog!.file, track, this.config).key;
      this.state.grant(user.id, caption);
      return { id: `ssb-${lang}-${caption}`, lang, label: 'Hospedado: ' + label + ' - Completa', url: new URL(`/${token}/subtitle/${key}/${caption}.srt`, this.config.publicBaseUrl).toString() };
    });
    // No track in the viewer's language: list nothing extra. A notice entry looked like a broken subtitle on the TV.
    if (!catalog.tracks.length) diag.gap = catalog.empty ?? 'empty_unclassified';
    else if (!preferred.has('all') && !shown.some(item => preferred.has(item.lang))) diag.gap = 'no_user_language';
    this.schedulePreparation(user, key, catalog);
    return { subtitles, cacheMaxAge: 0 };
  }
  /** A stored result, unless it was kept only for a while and that time is over. */
  private fresh(catalog: Catalog | undefined) { return catalog?.until !== undefined && catalog.until <= this.state.now() ? undefined : catalog; }
  /** The installation's first language with a complete (not forced/signs) track; Brazilian first for Portuguese. */
  private preferredTrack(user: Installation, catalog: Catalog): SubtitleTrack | undefined {
    if (user.languages.includes('all')) return;
    for (const lang of user.languages) {
      const candidates = catalog.tracks.filter(track => { const shown = display(catalog, track); return shown.lang === lang && !shown.partial; });
      const best = candidates.find(track => /brasil/i.test(track.label)) || candidates[0];
      if (best) return best;
    }
  }
  private preparing?: { key: string; controller: AbortController };
  /** Start the viewer's track right after the catalog, while the TV is still on the list; only when nothing else waits. */
  private schedulePreparation(user: Installation, catalogKey: string, catalog: Catalog) {
    const track = this.preferredTrack(user, catalog);
    if (!track) return;
    const key = trackTicket(catalog.file, track, this.config).key;
    setImmediate(() => void (async () => {
      try {
        if (this.preparing || this.closing || this.queue.status.active || this.queue.status.queued || this.queue.has('caption:' + key)) return;
        if (await this.state.read(key) !== null) return;
        this.state.consume(PREPARE_OWNER, 'prepare', PREPARE_PER_HOUR, 3600000);
      } catch { return; }
      const controller = new AbortController();
      this.preparing = { key, controller };
      this.state.record(user.id, 'prepare');
      await this.prepare(user, catalogKey, catalog, track, controller.signal).catch(() => {});
      if (this.preparing?.controller === controller) this.preparing = undefined;
    })());
  }
  /** Real requests for other work always win: stop a speculative extraction (its checkpoint is kept). */
  private cancelPreparation(except?: string) {
    if (!this.preparing) return;
    if (this.preparing.key === except) { this.preparing = undefined; return; } // claimed by the viewer: no longer cancellable
    this.preparing.controller.abort(); this.preparing = undefined;
  }
  private async prepare(user: Installation, catalogKey: string, catalog: Catalog, track: SubtitleTrack, stop?: AbortSignal): Promise<string> {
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
        if (!stop) this.state.consume(user.id, 'extractions', 6, 3600000);
        const resolveSource = async () => {
          phase = 'resolve';
          const file = await this.operations.resolve(request, { prefer: catalog.file.engine, ...(catalog.viaAddons || catalog.viaMetadata ? { known: catalog.file } : {}) });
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
            result = await this.operations.extract(file, { ...this.config, subtitleReaders: 12 }, track, (completed, total) => { progressed = completed; this.lastJob = { status: 'extracting', language: track.lang, completed, total, segment }; }, text => this.state.put(key, text, 'preview'), stop);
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
        if (track.lang === 'und') this.rememberDetectedLanguage(catalogKey, track.number, result.text);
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
  private rememberDetectedLanguage(catalogKey: string, number: number, text: string) {
    try {
      const lang = textLanguage(text), current = this.state.catalog<Catalog>(catalogKey);
      if (!lang || !current || current.hints?.[number]?.lang) return;
      this.state.saveCatalog(catalogKey, { ...current, hints: { ...current.hints, [number]: { ...current.hints?.[number], lang } } });
    } catch { /* Labels are cosmetic. */ }
  }
  async caption(user: Installation, catalogKey: string, key: string, preview = false): Promise<string | null> {
    if (!/^[a-f0-9]{64}$/.test(catalogKey) || !/^[a-f0-9]{64}$/.test(key) || !this.state.permitted(user.id, key)) throw new SafeError('caption_not_authorized');
    const cached = await this.state.read(key);
    if (cached !== null) { this.metrics.captionsCached++; this.state.record(user.id, 'caption_hit'); return cached; }
    if (preview) return this.state.read(key, 'preview');
    this.cancelPreparation(key);
    const catalog = this.state.catalog<Catalog>(catalogKey);
    if (!catalog) throw new SafeError('reopen_episode_required');
    const track = catalog.tracks.find(t => trackTicket(catalog.file, t, this.config).key === key);
    if (!track) throw new SafeError('caption_not_authorized');
    return this.prepare(user, catalogKey, catalog, track);
  }
  /**
   * The TV gives up on a subtitle request after ~9 s. When the complete caption is not ready by
   * previewAfterMs, answer with the progressive preview (the start of the track) if one exists;
   * the full extraction keeps running in the shared job and later requests get the complete file.
   */
  async deliver(user: Installation, catalogKey: string, key: string, previewAfterMs = this.previewAfterMs): Promise<{ text: string; partial: boolean } | null> {
    const full = this.caption(user, catalogKey, key);
    if (!(previewAfterMs > 0)) { const text = await full; return text === null ? null : { text, partial: false }; }
    full.catch(() => { /* Observed by the shared job; a preview answer must not leave it unhandled. */ });
    let timer: NodeJS.Timeout | undefined;
    const early = await Promise.race([full.then(text => ({ text })), new Promise<null>(yes => { timer = setTimeout(() => yes(null), previewAfterMs); timer.unref(); })]).finally(() => clearTimeout(timer));
    if (early) return early.text === null ? null : { text: early.text, partial: false };
    const preview = await this.state.read(key, 'preview').catch(() => null);
    if (preview !== null) { this.state.record(user.id, 'delivery_preview'); return { text: preview, partial: true }; }
    const text = await full;
    return text === null ? null : { text, partial: false };
  }
  previewAfterMs = 7000;
  status() { return { queue: this.queue.status, cache: this.state.stats(), lastJob: this.lastJob, lastCatalog: this.lastCatalog, telemetry: this.state.telemetry(), ...this.metrics }; }
  private closing = false;
  async close() { this.closing = true; this.cancelPreparation(); clearInterval(this.timer); await this.queue.close(); await this.housekeep(); this.state.close(); }
}
