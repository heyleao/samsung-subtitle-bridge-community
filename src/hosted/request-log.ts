import { sourceSearch, type SourceSearch } from '../source-search.js';

/**
 * One JSON line per subtitles/caption request on stdout, for diagnosing failures from `docker logs`.
 * Only the media id (tt…/kitsu…), route, outcome code, timing and which identity fields the client
 * sent, plus counts of what the source search considered. Never tokens, installation ids, addresses, filenames, torrent hashes or URLs.
 */
export type RequestLogEntry = {
  route: 'subtitles' | 'caption';
  id?: string;
  outcome: string;
  ms: number;
  tracks?: number;
  ext?: 'mkv' | 'other' | 'none';
  has?: { filename: boolean; size: boolean; hash: boolean };
  search?: SourceSearch;
};
const MEDIA_ID = /^(tt\d{1,12}(?::\d{1,4}:\d{1,4})?|kitsu:\d{1,12}(?::\d{1,4})?)$/;
const CODE = /^[a-z][a-z0-9_-]{0,63}$/;
let sink: (line: string) => void = line => { process.stdout.write(line + '\n'); };
export function setRequestLogSink(next: (line: string) => void) { sink = next; }
/** The kind of file the client named, never the name itself. */
export function fileKind(filename: string | undefined): 'mkv' | 'other' | 'none' {
  return filename === undefined || filename === '' ? 'none' : filename.toLowerCase().endsWith('.mkv') ? 'mkv' : 'other';
}
export function requestLog(entry: RequestLogEntry) {
  try {
    const search = sourceSearch(entry.search);
    const line = {
      t: new Date().toISOString(), event: 'request', route: entry.route,
      id: entry.id !== undefined && MEDIA_ID.test(entry.id) ? entry.id : entry.id === undefined ? undefined : 'invalid',
      outcome: CODE.test(entry.outcome) ? entry.outcome : 'unclassified',
      ms: Math.max(0, Math.round(entry.ms)),
      ...(Number.isInteger(entry.tracks) ? { tracks: entry.tracks } : {}),
      ...(entry.ext ? { ext: entry.ext } : {}),
      ...(entry.has ? { has: { filename: !!entry.has.filename, size: !!entry.has.size, hash: !!entry.has.hash } } : {}),
      ...(search ? { search } : {}),
    };
    sink(JSON.stringify(line));
  } catch { /* Logging never breaks a request. */ }
}
