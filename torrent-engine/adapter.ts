import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';
import { openSubtitlesHash } from '../dist/src/engine.js';
import { sameTorrentTextFiles } from '../dist/src/sidecars.js';
import { addonFetcher, addonList, type AddonJson } from '../dist/src/stream-addons.js';
import { addonHost, type AddonSearch, type MetadataSearch } from '../dist/src/source-search.js';

type Extra = { filename?: string; videoSize?: string; videoHash?: string };
/** filename: the provider's name for a source found by the client's hash and size instead of its name. */
type Source = { infoHash: string; fileIdx: number; sizeHint?: number; filename?: string };
/** A source a catalog already chose and verified: opened directly, without searching again. */
type Known = { infoHash: string; fileIdx: number; filename: string; size: number };
type Hint = { prefer?: string; exclude?: string[]; addons?: string[]; known?: Known };
/** A torrent the provider lists without saying which file it holds. Never part of the trace. */
export type Unlisted = { infoHash: string; title: string; seeders?: number; sizeHint?: number; filename?: string };
type Listing = { until: number; files?: { index: number; name: string; length: number }[] };
/** Counts for the request log (see src/source-search.ts); never names, hashes or sizes. */
export type Trace = { provider?: 'torrentio' | 'addons'; addons?: AddonSearch[]; metadata?: MetadataSearch; listed: number; named: number; candidates: number; tested: number; mismatch: { name: number; size: number; hash: number }; oversized?: number; silent?: number; prefetched?: number };
export function newTrace(): Trace { return { listed: 0, named: 0, candidates: 0, tested: 0, mismatch: { name: 0, size: 0, hash: 0 } }; }
type File = { name: string; length: number; offset: number; path?: string };
type Entry = { hash: string; index: number; files: File[]; touched: number; bytes: number; requestKey: string; verifiedHash?: string };
type Options = { backend: string; authorization: string; provider?: typeof torrentioSources; addonJson?: AddonJson; fetcher?: typeof fetch; port?: number;
  maxMediaBytes?: number; segmentBytes?: number; metadataTimeoutMs?: number; lateMetadataMs?: number; log?: (line: string) => void; pieceCache?: { clear: () => Promise<void>; bytes: () => Promise<number>; check: () => Promise<void> } };
const MAX_RANGE = 8 * 1024 * 1024;
// Per torrent entry; a segmented extraction starts a fresh entry for each segment.
const MAX_BYTES = 128 * 1024 * 1024;
// Finish with a classified response before the extraction client's 20s deadline.
const STREAM_TIMEOUT_MS = 18000;
/** The TV waits this long for a swarm's file list. Some releases need over 20 s (One Piece took 76 s in all on the beta). */
export const METADATA_TIMEOUT_MS = 60000;
/**
 * After a missed wait the swarm is asked again for up to 2 min more, but only while the engine has nothing
 * else to do: any new request cancels it at once. If rqbit gives up early, it is asked again until the budget
 * is spent. Only the .torrent file is kept, so the next request for that source opens it without waiting.
 */
export const LATE_METADATA_MS = 120000;
/** Pause before asking again after rqbit gave up on a swarm early. */
const LATE_PAUSE_MS = 2000;
const LATE_RETRY_MS = 10 * 60000, MAX_LATE_FAILURES = 100;
/** .torrent files by info hash, bounded in count, bytes and age; the oldest go first. */
export function torrentCache(limits = { entries: 32, bytes: 8 * 1024 * 1024, ttlMs: 6 * 3600000 }, now = () => Date.now()) {
  const items = new Map<string, { torrent: Buffer; at: number }>();
  return {
    get(hash: string) {
      const item = items.get(hash);
      if (item && now() - item.at > limits.ttlMs) items.delete(hash);
      return items.get(hash)?.torrent;
    },
    set(hash: string, torrent: Buffer) {
      items.delete(hash);
      if (torrent.length > limits.bytes) return;
      items.set(hash, { torrent, at: now() });
      let total = 0; for (const item of items.values()) total += item.torrent.length;
      for (const [key, item] of items) {
        if (items.size <= limits.entries && total <= limits.bytes) break;
        items.delete(key); total -= item.torrent.length;
      }
    },
    get size() { return items.size; },
  };
}
export const MAX_PARALLEL_RANGES = 12;

/** Coarse size class for a rejected file: enough to size the limit, never the exact size. */
export function mediaTooLargeCode(bytes: number) {
  const gib = 1024 ** 3;
  return bytes <= 3 * gib ? 'media_too_large_le3g' : bytes <= 6 * gib ? 'media_too_large_le6g' : bytes <= 12 * gib ? 'media_too_large_le12g' : 'media_too_large_gt12g';
}
const UNITS: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
/** The provider prints each file's size (e.g. "💾 1.36 GB") in the stream title. */
export function displayedSize(title: unknown): { text: string; bytes: number } | undefined {
  const match = typeof title === 'string' ? title.match(/💾\s*(\d{1,6}(?:\.\d{1,3})?)\s*(B|KB|MB|GB|TB)\b/) : null;
  if (!match) return;
  const bytes = Number(match[1]) * UNITS[match[2]!]!;
  return Number.isFinite(bytes) && bytes > 0 ? { text: `${match[1]} ${match[2]}`, bytes } : undefined;
}
/** Printed sizes are rounded and may use 1000 or 1024 units: accept 3% either way. */
export function matchesSizeHint(length: number, hint: number) {
  return [hint, hint * 1000 ** 3 / 1024 ** 3, hint * 1024 ** 3 / 1000 ** 3].some(value => Math.abs(length - value) <= value * 0.03);
}

export class EngineError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status = 400) { super(code); this.code = code; this.status = status; }
}

function failure(error: unknown) { return error instanceof EngineError ? { status: error.status, code: error.code } : { status: 503, code: 'engine_unavailable' }; }

async function bounded(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new EngineError('empty_upstream', 502);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > limit) throw new EngineError('upstream_budget', 502);
      chunks.push(chunk.value);
    }
  } catch (error) { await reader.cancel(); throw error; }
  finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}

function mkvName(name: unknown): name is string {
  return typeof name === 'string' && !!name && name.length <= 1024 && !/[\x00-\x1f]/.test(name) && name.toLowerCase().endsWith('.mkv');
}
/** A missing filename is accepted only with the client's OpenSubtitles hash and size, which then identify the file. */
export function validateExtra(extra: Extra): void {
  if (!extra || (extra.filename === undefined ? !hashVerifiable(extra) : !mkvName(extra.filename))) throw new EngineError('exact_mkv_filename_required');
  if (extra.videoSize !== undefined && (!/^\d{1,12}$/.test(extra.videoSize) || Number(extra.videoSize) < 1 || Number(extra.videoSize) > 32 * 1024 ** 3)) throw new EngineError('invalid_video_size');
  if (extra.videoHash !== undefined && !/^[a-f\d]{16}$/i.test(extra.videoHash)) throw new EngineError('invalid_video_hash');
}

function hashVerifiable(extra: Extra) { return !!extra && /^[a-f\d]{16}$/i.test(extra.videoHash || '') && /^\d{1,12}$/.test(extra.videoSize || '') && Number(extra.videoSize) >= 131072; }
/** At most 4 candidates are fingerprinted, one torrent at a time (head and tail 64 KiB each). */
const MAX_HASH_CANDIDATES = 4;
/**
 * A printed size this far above the limit cannot be a file under it, whichever unit it was printed in:
 * opening the torrent would only find that out after the swarm sends its file list.
 */
export function clearlyOversized(sizeHint: number | undefined, limit: number) { return sizeHint !== undefined && sizeHint * 1000 ** 3 / 1024 ** 3 * 0.97 > limit; }
/**
 * Torrents listed without file details: measured on the server, 11 of the 14 that answered did so
 * within 3 s, and the TV gives up on a list after about 9 s.
 */
const MAX_METADATA_LOOKUPS = 4, METADATA_BUDGET_MS = 4000;
const MAX_LISTINGS = 100, LISTING_TTL_MS = 6 * 3600000, LISTING_RETRY_MS = 10 * 60000;

function validateSearch(type: string, id: string, extra: Extra) {
  validateExtra(extra);
  if (!['movie', 'series'].includes(type) || !/^(tt\d{1,12}(?::\d{1,4}:\d{1,4})?|kitsu:\d{1,12}(?::\d{1,4})?)$/.test(id)) throw new EngineError('unsupported_media_id');
}

export async function torrentioSources(type: string, id: string, extra: Extra, fetcher: typeof fetch = fetch, trace: Trace = newTrace(), unlisted: Unlisted[] = []): Promise<Source[]> {
  validateSearch(type, id, extra);
  trace.provider = 'torrentio';
  const url = `https://torrentio.strem.fun/stream/${type}/${encodeURIComponent(id)}.json`;
  const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
  if (!response.ok) throw new EngineError('source_provider_unavailable', 503);
  const data = JSON.parse((await bounded(response, 2 * 1024 * 1024)).toString('utf8'));
  if (!Array.isArray(data.streams) || data.streams.length > 500) throw new EngineError('invalid_source_inventory', 502);
  return selectSources(data.streams, extra, trace, unlisted);
}

const ADDON_TIMEOUT_MS = 12000, MAX_ADDON_STREAMS = 1000;
/**
 * Asks every chosen addon at once and matches over all their answers; one that fails or is slow
 * only loses its own entries. Streams that are ready-made links (debrid) have no torrent to read:
 * they are counted, never opened.
 */
export async function addonSources(type: string, id: string, extra: Extra, addons: string[], json: AddonJson, trace: Trace = newTrace(), unlisted: Unlisted[] = []): Promise<Source[]> {
  validateSearch(type, id, extra);
  trace.provider = 'addons';
  const name = extra.filename?.normalize('NFC');
  const answers = await Promise.all(addons.map(async (manifest, index) => {
    const count: AddonSearch = { slot: index + 1, host: addonHost(new URL(manifest).hostname), outcome: 'ok', streams: 0, infohash: 0, usable: 0, url_only: 0, named: 0 };
    let streams: any[] = [];
    try {
      const data = await json(manifest.replace(/manifest\.json$/, `stream/${type}/${encodeURIComponent(id)}.json`), { timeoutMs: ADDON_TIMEOUT_MS, maxBytes: 4 * 1024 * 1024 }) as { streams?: unknown } | null;
      if (!Array.isArray(data?.streams)) count.outcome = 'invalid'; else streams = data.streams.slice(0, MAX_ADDON_STREAMS);
    } catch (error) { const code = (error as { code?: unknown })?.code; count.outcome = code === 'addon_timeout' ? 'timeout' : code === 'addon_invalid_response' || code === 'addon_response_budget' ? 'invalid' : 'unavailable'; }
    count.streams = streams.length;
    for (const stream of streams) {
      if (typeof stream?.infoHash !== 'string') { if (stream?.url || stream?.externalUrl) count.url_only++; continue; }
      count.infohash++;
      if (indexed(stream)) count.usable++;
      if (name !== undefined && typeof stream.behaviorHints?.filename === 'string' && stream.behaviorHints.filename.normalize('NFC') === name) count.named++;
    }
    return { count, streams };
  }));
  trace.addons = answers.map(a => a.count);
  if (answers.every(a => a.count.outcome !== 'ok')) throw new EngineError('source_provider_unavailable', 503);
  return selectSources(answers.flatMap(a => a.streams), extra, trace, unlisted);
}
/** Enough to open one exact file: torrent, position in it, and its name. */
function indexed(stream: any): boolean {
  return /^[a-f\d]{40}$/i.test(stream?.infoHash || '') && Number.isSafeInteger(stream.fileIdx) && stream.fileIdx >= 0 && stream.fileIdx <= 4095 && typeof stream.behaviorHints?.filename === 'string';
}

/** Words of a release name, for ordering only; the real file name decides. */
const words = (text: string) => new Set(text.toLowerCase().replace(/\.mkv$/, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean));
/**
 * The torrents most likely to hold the requested file, best first. Those known to have no seeds are
 * left out: measured on the server, none of them delivered its file list.
 */
export function likelyUnlisted(unlisted: Unlisted[], extra: Extra): Unlisted[] {
  const wanted = extra.filename === undefined ? undefined : words(extra.filename), size = extra.videoSize === undefined ? undefined : Number(extra.videoSize);
  const score = (item: Unlisted) => {
    const own = words(item.filename ?? item.title);
    return (wanted?.size ? [...wanted].filter(word => own.has(word)).length / wanted.size : 0) + (size !== undefined && item.sizeHint && matchesSizeHint(size, item.sizeHint) ? 1 : 0);
  };
  const unique = new Map(unlisted.filter(item => item.seeders !== 0).map(item => [item.infoHash, item]));
  return [...unique.values()].map(item => ({ item, score: score(item) })).sort((a, b) => b.score - a.score || (b.item.seeders ?? 0) - (a.item.seeders ?? 0)).map(x => x.item);
}
function seeders(title: string) { const match = title.match(/👤\s*(\d{1,7})/); return match ? Number(match[1]) : undefined; }

function selectSources(streams: any[], extra: Extra, trace: Trace, unlisted: Unlisted[]): Source[] {
  trace.listed = streams.length;
  const matches = new Map<string, Source>(), sizes = new Map<string, string | undefined>(), bySize: Source[] = [];
  const size = extra.videoSize === undefined ? undefined : Number(extra.videoSize);
  for (const stream of streams) {
    if (!indexed(stream)) {
      if (typeof stream?.infoHash === 'string' && /^[a-f\d]{40}$/i.test(stream.infoHash) && unlisted.length < 1000) {
        const title = String(stream.title ?? stream.description ?? '').slice(0, 1024), printed = displayedSize(title), filename = stream.behaviorHints?.filename;
        unlisted.push({ infoHash: stream.infoHash.toLowerCase(), title: title.split('\n')[0]!, seeders: seeders(title), ...(printed ? { sizeHint: printed.bytes } : {}), ...(mkvName(filename) ? { filename } : {}) });
      }
      continue;
    }
    const hints = stream.behaviorHints;
    const printed = displayedSize(stream.title) ?? displayedSize(stream.description);
    const source: Source = { infoHash: stream.infoHash.toLowerCase(), fileIdx: stream.fileIdx, ...(printed ? { sizeHint: printed.bytes } : {}) };
    const id = `${source.infoHash}:${source.fileIdx}`;
    // A source with the client's exact byte size (or, without it, a matching printed size) is a hash candidate.
    const sameSize = size !== undefined && (hints.videoSize !== undefined ? Number(hints.videoSize) === size : !!printed && matchesSizeHint(size, printed.bytes));
    if (sameSize && mkvName(hints.filename) && !bySize.some(s => `${s.infoHash}:${s.fileIdx}` === id)) bySize.push({ ...source, filename: hints.filename.normalize('NFC') });
    if (extra.filename === undefined || hints.filename.normalize('NFC') !== extra.filename.normalize('NFC')) continue;
    trace.named++;
    if (size !== undefined && hints.videoSize !== undefined && Number(hints.videoSize) !== size) continue;
    // Without the provider's byte size, the printed size must fit the client's (different encodes share names).
    if (size !== undefined && hints.videoSize === undefined && printed && !matchesSizeHint(size, printed.bytes)) continue;
    // Two addons may list the same file; keep the entry that says its size.
    if (!matches.has(id) || !sizes.get(id) && printed) { matches.set(id, source); sizes.set(id, printed?.text); }
  }
  trace.candidates = matches.size || (hashVerifiable(extra) ? bySize.length : 0);
  if (!matches.size) {
    // Not listed under the client's name (another provider's name, or no name at all): with the
    // client's OpenSubtitles hash and size, try sources of that size; resolve() verifies the hash.
    if (!hashVerifiable(extra) || !bySize.length) throw new EngineError('exact_source_not_found', 409);
    if (bySize.length > MAX_HASH_CANDIDATES) throw new EngineError('ambiguous_source', 409);
    return bySize;
  }
  if (matches.size > MAX_HASH_CANDIDATES) throw new EngineError('ambiguous_source', 409);
  if (matches.size > 1 && !hashVerifiable(extra)) {
    // Samsung TVs send only the filename. Reposts and season packs often share it, but so do
    // different encodes (1080p/720p, BD/WEB). Accept only when every source prints the same size;
    // resolve() then checks the real file length against it.
    const printed = new Set(sizes.values());
    if (printed.size !== 1 || printed.has(undefined)) throw new EngineError('ambiguous_source', 409);
  }
  return [...matches.values()];
}

export function createTorrentAdapter(options: Options) {
  const origin = new URL(options.backend);
  if (origin.origin !== 'http://127.0.0.1:3030') throw new EngineError('loopback_backend_required');
  if (!options.authorization.startsWith('Basic ')) throw new EngineError('backend_auth_required');
  const fetcher = options.fetcher || fetch;
  const provider = options.provider || torrentioSources;
  const addonJson = options.addonJson || addonFetcher();
  let entry: Entry | undefined;
  let resolving: Promise<unknown> | undefined;
  let resolvingKey: string | undefined;
  let active = 0;
  let closed = false;
  let faulted = false;
  const rangeFailures = { temporary: 0, invalid: 0, budget: 0, segment: 0 };
  const pendingControllers = new Set<AbortController>();
  const prefetched = torrentCache();
  const lateFailures = new Map<string, number>();
  const lateStats = { started: 0, cached: 0, cancelled: 0, timed_out: 0, used: 0 };
  let late: { controller: AbortController; done: Promise<void> } | undefined;
  const log = options.log ?? (line => console.log(line));
  /** s: seconds spent; asks: how many adds it took; status: rqbit's last refusal, a number only. */
  function lateOutcome(outcome: 'cached' | 'cancelled' | 'timed_out', detail: { s: number; asks: number; status?: number }) {
    lateStats[outcome]++;
    log(JSON.stringify({ t: new Date().toISOString(), event: 'late_metadata', outcome, ...detail }));
  }
  const freshTorrent = (hash: string) => prefetched.get(hash);
  /** Asks a swarm that missed the wait again, while nothing else uses the engine. */
  function startLate(source: Source) {
    const wait = options.lateMetadataMs ?? LATE_METADATA_MS, hash = source.infoHash;
    if (late || closed || faulted || entry || resolving || wait <= 0 || freshTorrent(hash) || (lateFailures.get(hash) ?? 0) > Date.now()) return;
    const controller = new AbortController();
    pendingControllers.add(controller);
    lateStats.started++;
    const failed = () => {
      lateFailures.delete(hash); lateFailures.set(hash, Date.now() + LATE_RETRY_MS);
      for (const key of lateFailures.keys()) { if (lateFailures.size <= MAX_LATE_FAILURES) break; lateFailures.delete(key); }
    };
    const done = (async () => {
      const started = Date.now(), deadline = started + wait;
      let asks = 0, status: number | undefined;
      const detail = () => ({ s: Math.round((Date.now() - started) / 1000), asks, ...(status === undefined ? {} : { status }) });
      try {
        let added: Response | undefined;
        // rqbit may give up on a swarm before the budget: drop what it holds and ask again until the budget is spent.
        while (!added) {
          const left = deadline - Date.now();
          // The first ask always runs; asking again needs at least a second left.
          if (asks && left < 1000) { failed(); lateOutcome('timed_out', detail()); return; }
          asks++;
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(left + 5000)]);
          let response: Response | undefined;
          try { response = await backendResponse(`/torrents?is_url=true&paused=true&only_files=${source.fileIdx}&timeout_ms=${left}`, { method: 'POST', body: `magnet:?xt=urn:btih:${hash}`, signal }, left + 5000); }
          catch (error) { if (controller.signal.aborted || deadline - Date.now() < 1000) throw error; }
          await response?.body?.cancel();
          if (response?.ok) { added = response; break; }
          if (response) status = response.status;
          await discard(hash);
          if (deadline - Date.now() > LATE_PAUSE_MS + 1000) await pause(LATE_PAUSE_MS, undefined, { signal: controller.signal });
        }
        const torrent = await bounded(await backend(`/torrents/${hash}/metadata`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) }), 2 * 1024 * 1024);
        if (torrent[0] !== 0x64) throw new EngineError('invalid_torrent_metadata', 502);
        prefetched.set(hash, torrent); lateOutcome('cached', detail());
      } catch {
        if (controller.signal.aborted) lateOutcome('cancelled', detail());
        else { failed(); lateOutcome('timed_out', detail()); }
      } finally {
        pendingControllers.delete(controller);
        // Whether the add finished or was cut short, the engine must be left with no torrent.
        if (!closed) await discard(hash).catch(() => { faulted = true; });
        late = undefined;
      }
    })();
    late = { controller, done };
  }
  async function cancelLate() {
    const current = late;
    if (!current) return;
    current.controller.abort();
    await current.done;
  }
  function backendResponse(path: string, init: RequestInit = {}, timeout = 20000) {
    return fetcher(new URL(path, origin), { ...init, redirect: 'error', signal: init.signal || AbortSignal.timeout(timeout), headers: { ...Object.fromEntries(new Headers(init.headers)), authorization: options.authorization } });
  }
  async function checked(response: Response) {
    if (!response.ok) { await response.body?.cancel(); throw new EngineError('torrent_backend_unavailable', 503); }
    return response;
  }
  async function backend(path: string, init?: RequestInit, timeout?: number) {
    return checked(await backendResponse(path, init, timeout));
  }
  async function json(path: string, init?: RequestInit, timeout?: number) {
    return JSON.parse((await bounded(await backend(path, init, timeout), 2 * 1024 * 1024)).toString('utf8'));
  }
  async function waitForState(hash: string, expected: 'paused' | 'live', budgetUntil = Infinity) {
    const until = Math.min(Date.now() + 10000, budgetUntil);
    do {
      const state = await json(`/torrents/${hash}/stats/v1`, undefined, Math.max(1, Math.min(10000, until - Date.now())));
      if (state.state === expected) return;
      if (state.state === 'error') throw new EngineError('torrent_initialization_failed', 503);
      await new Promise(yes => setTimeout(yes, 50));
    } while (Date.now() < until);
    throw new EngineError('torrent_initialization_timeout', 503);
  }
  async function verifyFingerprint(source: Source, file: File, extra: Extra, until: number, trace: Trace) {
    if (!extra.videoHash || !extra.videoSize || Number(extra.videoSize) !== file.length || file.length < 131072) throw new EngineError('ambiguous_source', 409);
    const read = async (start: number) => {
      await options.pieceCache?.check();
      const remaining = until - Date.now();
      if (remaining <= 0) throw new EngineError('source_verification_timeout', 503);
      const response = await backend(`/torrents/${source.infoHash}/stream/${source.fileIdx}`, { headers: { Range: `bytes=${start}-${start + 65535}` } }, Math.min(44000, remaining));
      if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${start}-${start + 65535}/${file.length}`) { await response.body?.cancel(); throw new EngineError('invalid_partial_response', 502); }
      const data = await bounded(response, 65536);
      if (data.length !== 65536) throw new EngineError('truncated_range', 502);
      return data;
    };
    const [head, tail] = await Promise.allSettled([read(0), read(file.length - 65536)]);
    if (head.status !== 'fulfilled') throw head.reason;
    if (tail.status !== 'fulfilled') throw tail.reason;
    // Stremio's lookup checksum is combined with exact name and size, not treated as cryptographic authenticity.
    if (openSubtitlesHash(head.value, tail.value, file.length) !== extra.videoHash.toLowerCase()) { trace.mismatch.hash++; throw new EngineError('source_fingerprint_mismatch', 409); }
  }
  async function discard(hash: string, addSettled = true) {
    try { await json(`/torrents/${hash}/delete`, { method: 'POST' }); }
    catch (error) {
      if (!addSettled) throw error;
      // A settled add can fail before rqbit registers the torrent. Check the
      // dedicated engine's inventory instead of relying on its delete status.
      const list = await json('/torrents', undefined, 2000);
      if (!Array.isArray(list?.torrents) || list.torrents.length !== 0) throw error;
    }
    await options.pieceCache?.clear();
  }
  /** File lists already read (or recently not delivered), so a repeated request costs nothing. */
  const listings = new Map<string, Listing>();
  function remember(infoHash: string, listing: Listing) {
    listings.delete(infoHash); listings.set(infoHash, listing);
    if (listings.size > MAX_LISTINGS) listings.delete(listings.keys().next().value!);
  }
  /** Reads a torrent's file list from the swarm without adding it to the engine or fetching any piece. */
  async function listFiles(infoHash: string, until: number, signal: AbortSignal) {
    const budget = until - Date.now();
    const response = await backendResponse(`/torrents?is_url=true&list_only=true&timeout_ms=${Math.max(1, budget)}`, { method: 'POST', body: `magnet:?xt=urn:btih:${infoHash}`, signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, budget + 250))]) });
    const data = JSON.parse((await bounded(await checked(response), 2 * 1024 * 1024)).toString('utf8')), details = data.details || data;
    if (details.info_hash !== infoHash || !Array.isArray(details.files) || details.files.length > 4096) throw new EngineError('invalid_torrent_metadata', 502);
    return (details.files as { name: unknown; length: unknown }[]).flatMap((file, index) => {
      const name = typeof file?.name === 'string' && file.name.length <= 2048 ? file.name.split('/').pop()! : undefined;
      return mkvName(name) && Number.isSafeInteger(file.length) && Number(file.length) > 0 ? [{ index, name: name.normalize('NFC'), length: Number(file.length) }] : [];
    }).slice(0, 1000);
  }
  /**
   * Asks the swarm, all at once and within one short budget, which files a few likely torrents hold,
   * and applies the usual rules: the exact name (and size, when known), or the size with the hash
   * still to be verified when the source is opened.
   */
  async function metadataSources(unlisted: Unlisted[], extra: Extra, trace: Trace, deadline: number): Promise<Source[]> {
    const likely = likelyUnlisted(unlisted, extra);
    if (!likely.length) return [];
    const started = Date.now(), until = Math.min(deadline, started + METADATA_BUDGET_MS), picked = likely.slice(0, MAX_METADATA_LOOKUPS);
    const metadata: MetadataSearch = trace.metadata = { eligible: likely.length, looked_up: picked.length, resolved: 0, cached: 0, timed_out: 0, matched: 0, ms: 0 };
    const name = extra.filename?.normalize('NFC'), size = extra.videoSize === undefined ? undefined : Number(extra.videoSize);
    const named: Source[] = [], sized: Source[] = [], enough = new AbortController();
    await Promise.all(picked.map(async ({ infoHash }) => {
      let files = listings.get(infoHash);
      if (files && files.until > started) metadata.cached++;
      else try {
        files = { until: Date.now() + LISTING_TTL_MS, files: await listFiles(infoHash, until, enough.signal) };
        metadata.resolved++; remember(infoHash, files);
      } catch {
        if (enough.signal.aborted) return;
        metadata.timed_out++; remember(infoHash, { until: Date.now() + LISTING_RETRY_MS }); return;
      }
      for (const file of files.files ?? []) {
        if (size !== undefined && file.length !== size) continue;
        if (name !== undefined && file.name === name) named.push({ infoHash, fileIdx: file.index, sizeHint: file.length });
        else if (hashVerifiable(extra)) sized.push({ infoHash, fileIdx: file.index, sizeHint: file.length, filename: file.name });
      }
      // Name and byte size agree: no need to wait for slower swarms.
      if (size !== undefined && named.length) enough.abort();
    }));
    metadata.ms = Date.now() - started;
    const matches = named.length ? named : sized;
    metadata.matched = matches.length;
    // The name alone cannot tell different encodes apart.
    if (named.length > 1 && new Set(named.map(source => source.sizeHint)).size > 1) throw new EngineError('ambiguous_source', 409);
    return matches.slice(0, MAX_HASH_CANDIDATES);
  }
  async function retire() {
    if (!entry) return;
    if (active) throw new EngineError('torrent_busy', 429);
    const old = entry;
    entry = undefined;
    try { await discard(old.hash); }
    catch (error) { faulted = true; throw error; }
  }
  /** prefer: the source a catalog already chose; exclude: sources whose swarm delivered nothing. */
  async function resolve(type: string, id: string, extra: Extra, hint: Hint = {}, trace: Trace = newTrace()) {
    validateExtra(extra);
    const exclude = Array.isArray(hint.exclude) ? hint.exclude : [];
    if (hint.prefer !== undefined && !/^[a-f\d]{40}$/.test(hint.prefer) || exclude.length > 4 || exclude.some(h => typeof h !== 'string' || !/^[a-f\d]{40}$/.test(h))) throw new EngineError('invalid_source_hint');
    const known = hint.known;
    if (known !== undefined && (!known || !/^[a-f\d]{40}$/.test(known.infoHash) || !Number.isSafeInteger(known.fileIdx) || known.fileIdx < 0 || known.fileIdx > 4095 || !mkvName(known.filename) || !Number.isSafeInteger(known.size) || known.size < 1)) throw new EngineError('invalid_source_hint');
    let addons: string[];
    try { addons = addonList(hint.addons, true).urls; } catch { throw new EngineError('invalid_source_hint'); }
    if (closed) throw new EngineError('engine_stopping', 503);
    if (faulted) throw new EngineError('engine_recovery_required', 503);
    const key = JSON.stringify([type, id, extra.filename?.normalize('NFC') ?? null, extra.videoSize, extra.videoHash, hint.prefer ?? null, [...exclude].sort(), ...(addons.length || known ? [addons, known ?? null] : [])]);
    if (resolving) {
      if (resolvingKey === key) return resolving;
      throw new EngineError('resolution_busy', 429);
    }
    let silentSource: Source | undefined;
    const task = (async () => {
      await cancelLate();
      // A live, verified source is pinned until retirement. Discovery and extraction
      // of that exact request must not wait on the provider a second time.
      if (entry?.requestKey === key) { entry.touched = Date.now(); return inventory(); }
      const unlisted: Unlisted[] = [];
      let until = Infinity;
      try {
        const found: Source[] = known ? [{ infoHash: known.infoHash, fileIdx: known.fileIdx, filename: known.filename }]
          : addons.length ? await addonSources(type, id, extra, addons, addonJson, trace, unlisted) : await provider(type, id, extra, fetcher, trace, unlisted);
        until = Date.now() + 75000;
        return await openOne(found, until);
      } catch (error) {
        // Nothing listed is the requested file: it may be in a torrent listed without its files.
        if (known || hint.prefer || faulted || !(error instanceof EngineError) || !['exact_source_not_found', 'source_identity_mismatch', 'source_fingerprint_mismatch'].includes(error.code)) throw error;
        until = Math.min(until, Date.now() + 75000);
        const more = await metadataSources(unlisted.filter(item => !exclude.includes(item.infoHash)), extra, trace, until);
        if (!more.length) throw exclude.length ? new EngineError('source_swarm_unavailable', 503) : error;
        return await openOne(more, until);
      }
    })();
    /** Opens the first source that is the requested file. */
    async function openOne(found: Source[], until: number) {
      const limit = options.maxMediaBytes ?? 504 * 1024 ** 2;
      // A chosen source is reopened as it is; otherwise sources printed far over the limit are not opened.
      const oversized = known ? [] : found.filter(s => !exclude.includes(s.infoHash) && clearlyOversized(s.sizeHint, limit));
      if (oversized.length) trace.oversized = (trace.oversized ?? 0) + oversized.length;
      const fitting = found.filter(s => !oversized.includes(s));
      if (oversized.length && !fitting.some(s => !exclude.includes(s.infoHash))) throw new EngineError(mediaTooLargeCode(Math.min(...oversized.map(s => s.sizeHint!))), 413);
      found = fitting;
      const sources = found.filter(s => !exclude.includes(s.infoHash)).sort((a, b) => Number(b.infoHash === hint.prefer) - Number(a.infoHash === hint.prefer));
      if (found.length && !sources.length) throw new EngineError('source_swarm_unavailable', 503);
      // Several sources: check the OpenSubtitles hash when the client sent one, otherwise
      // the provider's printed size (all equal, see torrentioSources) against the real length.
      // A source found by size instead of name is always fingerprinted before it is used.
      const byHash = !known && sources.some(s => s.filename !== undefined);
      if (byHash && !hashVerifiable(extra)) throw new EngineError('exact_source_not_found', 409);
      const verify = byHash || sources.length > 1 && hashVerifiable(extra);
      const bySize = sources.length > 1 && !verify;
      if (!sources.length || sources.length > MAX_HASH_CANDIDATES || bySize && sources.some(s => !s.sizeHint)) throw new EngineError('ambiguous_source', 409);
      /** The torrent's real file must carry the expected name and size; the trace keeps which one did not. */
      function compare(file: File | undefined, source: Source, trace: Trace): asserts file is File {
        const otherName = file?.name.normalize('NFC') !== (source.filename ?? extra.filename)?.normalize('NFC');
        const otherSize = !!file && (extra.videoSize !== undefined && Number(extra.videoSize) !== file.length || !!known && known.size !== file.length || bySize && !matchesSizeHint(file.length, source.sizeHint!));
        trace.tested++;
        if (otherName) trace.mismatch.name++;
        if (otherSize) trace.mismatch.size++;
        if (!file || otherName || otherSize) throw new EngineError('source_identity_mismatch', 409);
      }
      let lastError: unknown;
      for (const source of sources) {
        if (!/^[a-f\d]{40}$/.test(source.infoHash) || !Number.isSafeInteger(source.fileIdx) || source.fileIdx < 0 || source.fileIdx > 4095) throw new EngineError('invalid_source');
        const expected = (source.filename ?? extra.filename)?.normalize('NFC');
        if (!expected) throw new EngineError('exact_mkv_filename_required');
        if (entry?.hash === source.infoHash && entry.index === source.fileIdx) {
          const file = entry.files[entry.index]!;
          compare(file, source, trace);
          if (verify && entry.verifiedHash !== extra.videoHash!.toLowerCase()) {
            if (entry.bytes + 131072 > MAX_BYTES) throw new EngineError('extraction_budget', 429);
            await verifyFingerprint(source, file, extra, until, trace); entry.bytes += 131072; entry.verifiedHash = extra.videoHash!.toLowerCase();
          }
          entry.requestKey = key; entry.touched = Date.now(); return inventory();
        }
        await retire();
        // Metadata may arrive before file initialization completes. Stay paused until
        // selection is cleared, so large files cannot race into background downloads.
        const remaining = until - Date.now();
        if (remaining <= 1000) throw new EngineError('source_verification_timeout', 503);
        const metadataTimeout = Math.min(options.metadataTimeoutMs ?? METADATA_TIMEOUT_MS, remaining - 1000);
        let addSettled = false;
        try {
          const asked = Date.now();
          // A .torrent read in the background needs no file list from the swarm.
          const torrent = freshTorrent(source.infoHash);
          if (torrent) { trace.prefetched = (trace.prefetched ?? 0) + 1; lateStats.used++; }
          const added = torrent
            ? await backendResponse(`/torrents?paused=true&only_files=${source.fileIdx}`, { method: 'POST', body: new Uint8Array(torrent) }, 10000)
            : await backendResponse(`/torrents?is_url=true&paused=true&only_files=${source.fileIdx}&timeout_ms=${metadataTimeout}`, { method: 'POST', body: `magnet:?xt=urn:btih:${source.infoHash}` }, metadataTimeout + 1000);
          addSettled = true;
          // The engine answers an error once its metadata wait is over: no peer sent the file list, the engine itself is fine.
          if (!torrent && !added.ok && Date.now() - asked >= metadataTimeout - 1000) { await added.body?.cancel(); trace.silent = (trace.silent ?? 0) + 1; silentSource ??= source; throw new EngineError('source_swarm_unavailable', 503); }
          const data = JSON.parse((await bounded(await checked(added), 2 * 1024 * 1024)).toString('utf8'));
          await waitForState(source.infoHash, 'paused', until);
          await json(`/torrents/${source.infoHash}/update_only_files`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ only_files: [] }) });
          const details = data.details || data;
          if (details.info_hash !== source.infoHash || !Array.isArray(details.files) || !details.files.length || details.files.length > 4096) throw new EngineError('invalid_torrent_metadata', 502);
          let offset = 0;
          const files: File[] = details.files.map((file: { name: string; length: number }) => {
            if (typeof file.name !== 'string' || file.name.length > 2048 || !Number.isSafeInteger(file.length) || file.length < 0 || file.length > 32 * 1024 ** 3) throw new EngineError('torrent_metadata_budget', 413);
            const result = { name: file.name.split('/').pop()!, path: file.name, length: file.length, offset };
            offset += file.length;
            if (!Number.isSafeInteger(offset) || offset > 2 * 1024 ** 4) throw new EngineError('torrent_metadata_budget', 413);
            return result;
          });
          const file = files[source.fileIdx];
          compare(file, source, trace);
          if (file.length > (options.maxMediaBytes ?? 504 * 1024 ** 2)) throw new EngineError(mediaTooLargeCode(file.length), 413);
          await json(`/torrents/${source.infoHash}/start`, { method: 'POST' });
          await waitForState(source.infoHash, 'live', until);
          if (verify) await verifyFingerprint(source, file, extra, until, trace);
          entry = { hash: source.infoHash, index: source.fileIdx, files, touched: Date.now(), bytes: verify ? 131072 : 0, requestKey: key, ...(verify ? { verifiedHash: extra.videoHash!.toLowerCase() } : {}) };
          return inventory();
        } catch (error) {
          await discard(source.infoHash, addSettled).catch(() => { faulted = true; });
          lastError = error;
          const retryable = error instanceof EngineError && ['source_swarm_unavailable', 'source_identity_mismatch', 'source_fingerprint_mismatch', 'torrent_backend_unavailable', 'torrent_initialization_failed', 'torrent_initialization_timeout', 'media_piece_cache_budget', 'media_too_large_le3g', 'media_too_large_le6g', 'media_too_large_le12g', 'media_too_large_gt12g', 'torrent_metadata_budget'].includes(error.code) || error instanceof Error && ['TimeoutError', 'TypeError'].includes(error.name);
          if (sources.length < 2 || faulted || !retryable || Date.now() >= until) throw error;
        }
      }
      throw lastError || new EngineError('exact_source_not_found', 409);
    }
    resolving = task;
    resolvingKey = key;
    try { return await task; } finally {
      resolving = undefined; resolvingKey = undefined;
      if (silentSource) startLate(silentSource);
    }
  }
  function inventory() {
    if (!entry) return {};
    const video = entry.files[entry.index]!;
    const sidecars = new Set(sameTorrentTextFiles({ [entry.hash]: { files: entry.files } }, { engine: entry.hash, index: entry.index, size: video.length, filename: video.name, selected: true }).map(f => f.index));
    const files = entry.files.map((file, index) => ({ name: file.name, length: file.length, offset: file.offset, path: index === entry!.index || sidecars.has(index) ? file.path : '' }));
    return { [entry.hash]: { files, pieceLength: 1, selections: [{ from: video.offset, priority: 1 }], swarmPaused: false } };
  }
  async function body(request: IncomingMessage) {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 16384) throw new EngineError('request_budget', 413);
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  const server = createServer(async (request, response) => {
    const reply = (status: number, value: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(value));
    };
    try {
      if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress || '') || request.headers.origin) throw new EngineError('local_service_only', 403);
      if (request.method === 'GET' && request.url === '/health') {
        if (faulted) throw new EngineError('engine_recovery_required', 503);
        await json('/', undefined, 2000); return reply(200, { ready: true, mode: 'torrent', active, managed: Number(!!entry) });
      }
      if (request.method === 'GET' && request.url === '/stats.json') return reply(200, inventory());
      if (request.method === 'GET' && request.url === '/metrics') {
        const data = entry ? await json(`/torrents/${entry.hash}/stats/v1`) : undefined;
        const verified = Number(data?.live?.snapshot?.downloaded_and_checked_bytes);
        return reply(200, { active, managed: Number(!!entry), rangeBytes: entry?.bytes || 0,
          pieceCacheBytes: options.pieceCache ? await options.pieceCache.bytes() : null,
          verifiedTorrentBytes: Number.isSafeInteger(verified) && verified >= 0 ? verified : null, rangeFailures, lateMetadata: { ...lateStats, running: Number(!!late), kept: prefetched.size } });
      }
      if (request.method === 'POST' && request.url === '/resolve') {
        const value = await body(request);
        const trace = newTrace();
        // No provider in the trace: the pinned source or a shared resolution answered, nothing was searched.
        const search = () => trace.provider ? { search: trace } : {};
        try { return reply(200, { ...await resolve(value.type, value.id, value.extra, { prefer: value.prefer, exclude: value.exclude, addons: value.addons, known: value.known }, trace) as object, ...search() }); }
        catch (error) { const { status, code } = failure(error); return reply(status, { error: code, ...search() }); }
      }
      if (request.method === 'POST' && request.url === '/retire') {
        if (active || resolving) throw new EngineError('torrent_busy', 429);
        resolving = cancelLate().then(retire).finally(() => { resolving = undefined; });
        await resolving; return reply(200, { retired: true });
      }
      const match = request.url?.match(/^\/([a-f\d]{40})\/(\d{1,4})\/([^?]+)$/);
      if (resolving) throw new EngineError('resolution_busy', 429);
      if (request.method !== 'GET' || !match || !entry || entry.hash !== match[1]) throw new EngineError('media_not_found', 404);
      const fileIndex = Number(match[2]), video = entry.files[entry.index]!;
      if (fileIndex !== entry.index && !sameTorrentTextFiles(inventory(), { engine: entry.hash, index: entry.index, size: video.length, filename: video.name, selected: true }).some(f => f.index === fileIndex)) throw new EngineError('media_not_found', 404);
      const file = entry.files[fileIndex]!;
      if (decodeURIComponent(match[3]!) !== file.name) throw new EngineError('media_not_found', 404);
      const range = request.headers.range?.match(/^bytes=(\d{1,12})-(\d{1,12})$/);
      if (!range) throw new EngineError('bounded_range_required', 416);
      const start = Number(range[1]), end = Math.min(Number(range[2]), file.length - 1), bytes = end - start + 1;
      if (start > end || bytes < 1 || bytes > MAX_RANGE) throw new EngineError('range_budget', 416);
      if (active >= MAX_PARALLEL_RANGES) { rangeFailures.temporary++; throw new EngineError('range_busy', 503); }
      if (entry.bytes + bytes > MAX_BYTES) { rangeFailures.budget++; throw new EngineError('extraction_budget', 429); }
      active++;
      entry.bytes += bytes;
      entry.touched = Date.now();
      const controller = new AbortController();
      pendingControllers.add(controller);
      const disconnected = () => { if (!response.writableFinished) controller.abort(); };
      response.once('close', disconnected);
      try {
        try { await options.pieceCache?.check(); } catch (error) {
          if (!(error instanceof Error) || error.message !== 'piece_cache_budget') throw error;
          throw new EngineError('extraction_budget', 429);
        }
        // Soft limit below the hard guard: the caller keeps its checkpoint, retires
        // this torrent (clearing its pieces) and resumes the next segment.
        if (options.pieceCache && options.segmentBytes && await options.pieceCache.bytes() >= options.segmentBytes) {
          rangeFailures.segment++; throw new EngineError('segment_budget', 507);
        }
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(STREAM_TIMEOUT_MS)]);
        const upstream = await backendResponse(`/torrents/${entry.hash}/stream/${fileIndex}`, { headers: { Range: `bytes=${start}-${end}` }, signal });
        if ([500, 502, 503, 504].includes(upstream.status)) {
          await upstream.body?.cancel();
          throw new EngineError('range_upstream_unavailable', 503);
        }
        if (upstream.status !== 206 || upstream.headers.get('content-range') !== `bytes ${start}-${end}/${file.length}`) { await upstream.body?.cancel(); throw new EngineError('invalid_partial_response', 502); }
        const result = await bounded(upstream, bytes);
        if (result.length !== bytes) throw new EngineError('truncated_range', 503);
        response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${file.length}`, 'content-length': result.length, 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
        response.end(result);
      } catch (error) {
        if (error instanceof EngineError && error.code === 'segment_budget') { /* counted above */ }
        else if (error instanceof EngineError && error.status === 429) rangeFailures.budget++;
        else if (error instanceof EngineError && error.status === 502) rangeFailures.invalid++;
        else if (!controller.signal.aborted) rangeFailures.temporary++;
        throw error;
      } finally { active--; pendingControllers.delete(controller); response.off('close', disconnected); }
    } catch (error) {
      if (!response.headersSent && !response.destroyed) { const { status, code } = failure(error); reply(status, { error: code }); }
      else response.destroy();
    }
  });
  server.maxConnections = 20;
  server.requestTimeout = 70000;
  server.headersTimeout = 5000;
  const timer = setInterval(() => {
    if (!active && !resolving && entry && Date.now() - entry.touched > 600000) {
      resolving = retire().catch(() => {}).finally(() => { resolving = undefined; });
    }
  }, 30000);
  timer.unref();
  return {
    resolve, inventory,
    async listen() { await new Promise<void>((yes, no) => { server.once('error', no); server.listen(options.port ?? 11470, '127.0.0.1', yes); }); return (server.address() as AddressInfo).port; },
    async close() { closed = true; clearInterval(timer); for (const controller of pendingControllers) controller.abort(); server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); },
  };
}
