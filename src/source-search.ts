/**
 * What a source search did, for the request log: which provider was asked, how many of its
 * entries were considered and opened, and what did not match. Counts only; never names,
 * torrent hashes, addresses or exact sizes.
 */
export type SourceSearch = {
  provider: 'torrentio';
  /** Provider lookups: more than one when a dead swarm was skipped. */
  searches: number;
  /** Entries in the provider's latest answer, and how many of them carry the client's filename. */
  listed: number; named: number;
  /** Sources eligible to be opened in the latest lookup, and torrents actually opened and checked. */
  candidates: number; tested: number;
  /** Opened torrents whose file differed from the request, by what differed. */
  mismatch: { name: number; size: number; hash: number };
};
const PROVIDERS = ['torrentio'];
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 1000) : 0;

/** Rebuilds the object from known fields, so nothing unexpected can reach the log. */
export function sourceSearch(value: unknown): SourceSearch | undefined {
  if (!value || typeof value !== 'object') return;
  const v = value as Record<string, unknown>, m = (v.mismatch && typeof v.mismatch === 'object' ? v.mismatch : {}) as Record<string, unknown>;
  if (typeof v.provider !== 'string' || !PROVIDERS.includes(v.provider)) return;
  return { provider: v.provider as SourceSearch['provider'], searches: Math.max(1, count(v.searches)), listed: count(v.listed), named: count(v.named), candidates: count(v.candidates), tested: count(v.tested),
    mismatch: { name: count(m.name), size: count(m.size), hash: count(m.hash) } };
}
/** A request may search again after skipping a dead swarm: what was opened adds up, the listing is the latest. */
export function addSearch(before: SourceSearch | undefined, next: SourceSearch): SourceSearch {
  if (!before) return next;
  return { ...next, searches: before.searches + next.searches, tested: before.tested + next.tested,
    mismatch: { name: before.mismatch.name + next.mismatch.name, size: before.mismatch.size + next.mismatch.size, hash: before.mismatch.hash + next.mismatch.hash } };
}
