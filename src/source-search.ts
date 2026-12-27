/**
 * What a source search did, for the request log: which provider was asked, how many of its
 * entries were considered and opened, and what did not match. Counts only; never names,
 * torrent hashes, addresses or exact sizes.
 */
/** One chosen stream addon's answer, by its position in the installation's list. */
export type AddonSearch = { slot: number; host: string; outcome: 'ok' | 'timeout' | 'unavailable' | 'invalid'; streams: number; infohash: number; usable: number; url_only: number; named: number };
export type SourceSearch = {
  /** 'addons': the installation's own list; 'torrentio': the default. */
  provider: 'torrentio' | 'addons';
  /** Provider lookups: more than one when a dead swarm was skipped. */
  searches: number;
  /** Entries in the provider's latest answer, and how many of them carry the client's filename. */
  listed: number; named: number;
  /** Sources eligible to be opened in the latest lookup, and torrents actually opened and checked. */
  candidates: number; tested: number;
  /** Opened torrents whose file differed from the request, by what differed. */
  mismatch: { name: number; size: number; hash: number };
  /** Sources skipped because their printed size is over the limit, and swarms that sent no file list in time; absent when zero. */
  oversized?: number; silent?: number;
  /** Sources opened from a .torrent read in the background after an earlier request missed the wait. */
  prefetched?: number;
  addons?: AddonSearch[];
  /** Sources listed without file details whose file list was read from the swarm; absent when none was. */
  metadata?: MetadataSearch;
};
/** eligible: listed without file details and not known to lack seeds; looked up: asked now or cached; matched: files that fit the request. */
export type MetadataSearch = { eligible: number; looked_up: number; resolved: number; cached: number; timed_out: number; matched: number; ms: number };
const PROVIDERS = ['torrentio', 'addons'], OUTCOMES = ['ok', 'timeout', 'unavailable', 'invalid'];
/** Public addons worth telling apart; any other host could identify its owner. */
const HOSTS = ['torrentio.strem.fun', 'mediafusion.elfhosted.com', 'comet.elfhosted.com', 'thepiratebay-plus.strem.fun', 'torrentsdb.com'];
export const addonHost = (host: unknown) => typeof host === 'string' && HOSTS.includes(host) ? host : 'other';
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 1000) : 0;

/** Rebuilds the object from known fields, so nothing unexpected can reach the log. */
export function sourceSearch(value: unknown): SourceSearch | undefined {
  if (!value || typeof value !== 'object') return;
  const v = value as Record<string, unknown>, m = (v.mismatch && typeof v.mismatch === 'object' ? v.mismatch : {}) as Record<string, unknown>;
  if (typeof v.provider !== 'string' || !PROVIDERS.includes(v.provider)) return;
  return { provider: v.provider as SourceSearch['provider'], searches: Math.max(1, count(v.searches)), listed: count(v.listed), named: count(v.named), candidates: count(v.candidates), tested: count(v.tested),
    mismatch: { name: count(m.name), size: count(m.size), hash: count(m.hash) },
    ...(count(v.oversized) ? { oversized: count(v.oversized) } : {}), ...(count(v.silent) ? { silent: count(v.silent) } : {}), ...(count(v.prefetched) ? { prefetched: count(v.prefetched) } : {}),
    ...(v.provider === 'addons' && Array.isArray(v.addons) ? { addons: v.addons.slice(0, 5).map((value): AddonSearch => {
      const a = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
      return { slot: count(a.slot), host: addonHost(a.host), outcome: OUTCOMES.includes(a.outcome as string) ? a.outcome as AddonSearch['outcome'] : 'invalid', streams: count(a.streams), infohash: count(a.infohash), usable: count(a.usable), url_only: count(a.url_only), named: count(a.named) };
    }) } : {}),
    ...(v.metadata && typeof v.metadata === 'object' ? { metadata: metadataSearch(v.metadata as Record<string, unknown>) } : {}) };
}
function metadataSearch(m: Record<string, unknown>): MetadataSearch {
  return { eligible: count(m.eligible), looked_up: count(m.looked_up), resolved: count(m.resolved), cached: count(m.cached), timed_out: count(m.timed_out), matched: count(m.matched), ms: typeof m.ms === 'number' && m.ms >= 0 ? Math.min(Math.round(m.ms), 60000) : 0 };
}
/** A request may search again after skipping a dead swarm: what was opened adds up, the listing is the latest. */
export function addSearch(before: SourceSearch | undefined, next: SourceSearch): SourceSearch {
  if (!before) return next;
  const silent = (before.silent ?? 0) + (next.silent ?? 0);
  return { ...next, searches: before.searches + next.searches, tested: before.tested + next.tested, ...(silent ? { silent } : {}),
    mismatch: { name: before.mismatch.name + next.mismatch.name, size: before.mismatch.size + next.mismatch.size, hash: before.mismatch.hash + next.mismatch.hash } };
}
