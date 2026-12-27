import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../src/engine.js';
import { discoverTracks, extractTrack, MAX_TEXT_TRACKS } from '../src/extractor.js';
import { HostedState } from '../src/hosted/state.js';
import { HostedService, type MediaRequest, type RequestDiagnostics, SEARCHES_PER_HOUR } from '../src/hosted/service.js';
import { requestLog, setRequestLogSink } from '../src/hosted/request-log.js';
import { sourceSearch, type SourceSearch } from '../src/source-search.js';
import { SafeError, type Config, type MediaFile, type SubtitleTrack } from '../src/types.js';

const adapter = await import(new URL('../../torrent-engine/adapter.ts', import.meta.url).href);
const name = 'Movie.2026.1080p.WEB.mkv', hash = (c: string) => c.repeat(40), SIZE = 2 * 1024 ** 3;
const config = (dir: string, engineUrl = 'http://127.0.0.1:11470'): Config => ({ engineUrl, engineMode: 'torrent', publicBaseUrl: 'http://127.0.0.1:7019', bindHost: '127.0.0.1', port: 7019, allowedClients: ['127.0.0.1'], token: 'd'.repeat(64), cacheDirectory: dir, ffmpegPath: '/usr/bin/ffmpeg' });

// --- Minimal indexed MKV with one SRT cue per track ---
const id = (n: number) => Buffer.from(n.toString(16).padStart(n.toString(16).length + n.toString(16).length % 2, '0'), 'hex');
const el = (n: number, ...parts: Buffer[]) => { const body = Buffer.concat(parts), size = Buffer.alloc(4); size.writeUInt32BE(0x10000000 + body.length); return Buffer.concat([id(n), size, body]); };
const uint = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
function mkv(languages: string[], numbers = languages.map((_, i) => i + 1)) {
  const info = el(0x1549a966, el(0x2ad7b1, uint(1000000)));
  const tracks = el(0x1654ae6b, ...languages.map((language, i) => el(0xae, el(0xd7, uint(numbers[i]!)), el(0x83, Buffer.from([17])), el(0x86, Buffer.from('S_TEXT/UTF8')), el(0x22b59c, Buffer.from(language)))));
  const relative: number[] = [], timestamp = el(0xe7, uint(0)), blocks: Buffer[] = [];
  let at = timestamp.length;
  for (const number of numbers) {
    const vint = Buffer.alloc(2); vint.writeUInt16BE(0x4000 + number);
    const block = el(0xa0, el(0xa1, vint, Buffer.from([0, 0, 0]), Buffer.from(`Caption of track ${number}`)), el(0x9b, uint(1500)));
    relative.push(at); at += block.length; blocks.push(block);
  }
  const cluster = el(0x1f43b675, timestamp, ...blocks);
  const seekHead = (offsets: number[]) => el(0x114d9b74, ...[0x1654ae6b, 0x1c53bb6b].map((target, i) => el(0x4dbb, el(0x53ab, id(target)), el(0x53ac, uint(offsets[i]!)))));
  const base = seekHead([0, 0]).length + info.length, clusterAt = base + tracks.length;
  const cues = el(0x1c53bb6b, el(0xbb, el(0xb3, uint(0)), ...numbers.map((number, i) => el(0xb7, el(0xf7, uint(number)), el(0xf1, uint(clusterAt)), el(0xf0, uint(relative[i]!))))));
  return Buffer.concat([el(0x1a45dfa3, el(0x4282, Buffer.from('matroska'))), el(0x18538067, seekHead([base, clusterAt + cluster.length]), info, tracks, cluster, cues)]);
}
async function withMedia(data: Buffer, run: (file: MediaFile, engineUrl: string) => Promise<void>) {
  const server = createServer((request, response) => {
    const range = request.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
    if (!range) { response.writeHead(404).end(); return; }
    const start = Number(range[1]), end = Math.min(Number(range[2]), data.length - 1);
    response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 }).end(data.subarray(start, end + 1));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try { await run({ engine: hash('a'), index: 0, filename: name, size: data.length, selected: true }, `http://127.0.0.1:${(server.address() as AddressInfo).port}`); }
  finally { server.closeAllConnections(); server.close(); }
}
const many = (n: number, at: Record<number, string>) => Array.from({ length: n }, (_, i) => at[i] ?? ['fre', 'ger', 'ita', 'jpn', 'kor'][i % 5]!);

test('an MKV with more than 32 text tracks is indexed, and the bound and duplicate check remain', async () => {
  await withMedia(mkv(many(45, { 39: 'por' })), async (file, url) => {
    const found = await discoverTracks(file, config('/nonexistent', url));
    assert.equal(found.length, 45);
    assert.equal(found[39]!.lang, 'por');
  });
  await withMedia(mkv(many(MAX_TEXT_TRACKS, {})), async (file, url) => { assert.equal((await discoverTracks(file, config('/nonexistent', url))).length, MAX_TEXT_TRACKS); });
  await withMedia(mkv(many(MAX_TEXT_TRACKS + 1, {})), async (file, url) => { await assert.rejects(discoverTracks(file, config('/nonexistent', url)), /subtitle_track_budget/); });
  await withMedia(mkv(['por', 'eng'], [1, 1]), async (file, url) => { await assert.rejects(discoverTracks(file, config('/nonexistent', url)), /subtitle_track_budget/); });
});

test('a track past the 32nd is extracted with its own text', { skip: !existsSync('/usr/bin/ffmpeg') }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tracks-'));
  try {
    await withMedia(mkv(many(45, { 39: 'por' })), async (file, url) => {
      const { hint: _hint, ...track } = (await discoverTracks(file, config(dir, url)))[39]!;
      const result = await extractTrack(file, config(dir, url), track);
      assert.equal(result.track.number, 40);
      assert.match(result.text, /Caption of track 40$/m);
    });
  } finally { await rm(dir, { recursive: true }); }
});

const file: MediaFile = { engine: hash('a'), index: 0, filename: name, size: SIZE, selected: true };
const track = (number: number, lang: string): SubtitleTrack => ({ number, codec: 'S_TEXT/UTF8', language: lang, lang, label: `${lang} - embarcada #${number}`, fingerprint: number.toString(16).padStart(64, '0') });
const request = (n: number, extra: MediaRequest['extra'] = { filename: name }): MediaRequest => ({ type: 'movie', id: `tt${n}`, extra });
type Ops = NonNullable<ConstructorParameters<typeof HostedService>[2]>;
async function withService(operations: Partial<Ops>, run: (service: HostedService, state: HostedState, advance: (ms: number) => void) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'search-'));
  let now = 1800000000000;
  const state = new HostedState(dir, () => now);
  const service = new HostedService(config(dir), state, { resolve: async () => file, discover: async () => [track(1, 'eng')], extract: async () => { throw new SafeError('extraction_cancelled'); }, ...operations });
  try { await run(service, state, ms => { now += ms; }); }
  finally { await service.close(); await rm(dir, { recursive: true }); }
}

test('the list is bounded with the installation languages first, whatever their position in the file', async () => {
  await withService({ discover: async () => many(45, { 40: 'eng', 44: 'por' }).map((lang, i) => track(i + 1, lang)) }, async (service, state) => {
    const user = state.createInstallation(['por', 'eng']);
    const listed = (await service.subtitles(user.installation, request(1), user.token)).subtitles;
    assert.equal(listed.length, 32);
    assert.deepEqual(listed.slice(0, 3).map(s => s.lang), ['por', 'eng', 'fre']);
    // The catalog is shared: another installation still finds its own language in it.
    const other = state.createInstallation(['kor']);
    assert.equal((await service.subtitles(other.installation, request(1), other.token)).subtitles[0]!.lang, 'kor');
    const all = state.createInstallation(['all']);
    assert.equal((await service.subtitles(all.installation, request(1), all.token)).subtitles.length, 45);
  });
});

test('failed searches leave the catalog quota alone and are bounded by their own limit', async () => {
  let fail = true, resolved = 0;
  await withService({ resolve: async () => { resolved++; if (fail) throw new SafeError('source_identity_mismatch'); return file; } }, async (service, state, advance) => {
    const user = state.createInstallation(['eng']);
    const ask = async (n: number) => { const diag: RequestDiagnostics = {}; await service.subtitles(user.installation, request(n), user.token, diag).catch(() => {}); return diag.code; };
    for (let n = 1; n <= 8; n++) assert.equal(await ask(n), 'source_identity_mismatch');
    fail = false;
    for (let n = 11; n < 11 + SEARCHES_PER_HOUR; n++) assert.equal(await ask(n), undefined, 'every catalog of the hour is still available');
    assert.equal(await ask(11 + SEARCHES_PER_HOUR), 'rate_limited');
    advance(3600000); fail = true;
    for (let n = 21; n <= 32; n++) assert.equal(await ask(100 + n), 'source_identity_mismatch');
    const before = resolved;
    assert.equal(await ask(133), 'search_rate_limited');
    assert.equal(resolved, before, 'a spent limit does not reach the engine');
    // A spent limit lists nothing: a notice entry looked like a broken subtitle on the TV.
    assert.deepEqual((await service.subtitles(user.installation, request(134), user.token)).subtitles, []);
  });
});

test('a source that was found but fails while reading still counts as a catalog', async () => {
  await withService({ discover: async () => { throw new SafeError('subtitle_track_budget'); } }, async (service, state) => {
    const user = state.createInstallation(['eng']), codes: (string | undefined)[] = [];
    for (let n = 1; n <= SEARCHES_PER_HOUR + 1; n++) { const diag: RequestDiagnostics = {}; await service.subtitles(user.installation, request(n), user.token, diag).catch(() => {}); codes.push(diag.code); }
    assert.deepEqual(codes, [...Array(SEARCHES_PER_HOUR).fill('subtitle_track_budget'), 'rate_limited']);
  });
});

const search = (over: Partial<SourceSearch> = {}): SourceSearch => ({ provider: 'torrentio', searches: 1, listed: 40, named: 1, candidates: 1, tested: 1, mismatch: { name: 0, size: 1, hash: 0 }, ...over });

test('search counts reach the request diagnostics: merged requests share them, cached and limited ones have none', async () => {
  let calls = 0;
  await withService({
    resolve: async (_request, hint, searched) => { searched!(search()); await new Promise(yes => setTimeout(yes, 20)); if (hint?.exclude) return { ...file, engine: hash('b') }; return file; },
    discover: async () => { if (!calls++) throw new SafeError('range_upstream_unavailable'); return [track(1, 'eng')]; },
    release: async () => {},
  }, async (service, state) => {
    const a = state.createInstallation(['eng']), b = state.createInstallation(['eng']), first: RequestDiagnostics = {}, merged: RequestDiagnostics = {}, cached: RequestDiagnostics = {};
    await Promise.all([service.subtitles(a.installation, request(1), a.token, first), service.subtitles(b.installation, request(1), b.token, merged)]);
    assert.deepEqual(first.search, search({ searches: 2, tested: 2, mismatch: { name: 0, size: 2, hash: 0 } }));
    assert.deepEqual(merged.search, first.search);
    await service.subtitles(a.installation, request(1), a.token, cached);
    assert.equal(cached.search, undefined);
  });
});

/** rqbit stand-in whose files read as zeros. */
function backend(files: Record<string, { name: string; length: number }>) {
  const states = new Map<string, string>(), reply = (value: unknown) => new Response(JSON.stringify(value));
  return (async (input: URL | string, init: RequestInit = {}) => {
    const path = new URL(String(input)).pathname;
    if (path === '/torrents' && init.method === 'POST') { const h = String(init.body).slice(-40); states.set(h, 'paused'); return reply({ details: { info_hash: h, files: [files[h]] } }); }
    if (path === '/torrents') return reply({ torrents: [] });
    const [, , h, action] = path.split('/');
    if (action === 'stats') return reply({ state: states.get(h!) });
    if (action === 'start') states.set(h!, 'live');
    if (action === 'stream') { const [start, end] = new Headers(init.headers).get('range')!.slice(6).split('-').map(Number); return new Response(Buffer.alloc(end! - start! + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${files[h!]!.length}` } }); }
    return reply({});
  }) as unknown as typeof fetch;
}
const stream = (infoHash: string, filename: string, videoSize?: number) => ({ infoHash, fileIdx: 0, title: `${filename}\n💾 2 GB`, behaviorHints: { filename, ...(videoSize ? { videoSize } : {}) } });

test('the engine reports, over its HTTP API, what was searched and which check failed', async () => {
  let streams: unknown[] = [];
  const rqbit = backend({ [hash('a')]: { name: 'Renamed.mkv', length: SIZE }, [hash('b')]: { name, length: SIZE + 1 }, [hash('c')]: { name, length: SIZE }, [hash('e')]: { name: 'Other.mkv', length: SIZE } });
  const fetcher = (async (input: URL | string, init?: RequestInit) => String(input).startsWith('https://') ? new Response(JSON.stringify({ streams })) : rqbit(input, init)) as unknown as typeof fetch;
  const service = adapter.createTorrentAdapter({ backend: 'http://127.0.0.1:3030', authorization: 'Basic x', fetcher, maxMediaBytes: 8 * 1024 ** 3, port: 0 });
  const engine = new Engine(`http://127.0.0.1:${await service.listen()}`, fetch, 'torrent');
  const run = async (listed: unknown[], extra: MediaRequest['extra']) => {
    streams = listed; let seen: SourceSearch | undefined, code = 'ok';
    await engine.resolve(extra, { type: 'movie', id: 'tt1' }, s => { seen = s; }).catch(e => { code = e.code; });
    return [code, seen];
  };
  const size = String(SIZE), none = { name: 0, size: 0, hash: 0 };
  try {
    assert.deepEqual(await run([stream(hash('a'), 'Else.mkv')], { filename: name }), ['exact_source_not_found', search({ listed: 1, named: 0, candidates: 0, tested: 0, mismatch: none })]);
    assert.deepEqual(await run([stream(hash('a'), name, 5)], { filename: name, videoSize: size }), ['exact_source_not_found', search({ listed: 1, candidates: 0, tested: 0, mismatch: none })], 'listed by name, with another size');
    assert.deepEqual(await run([stream(hash('a'), name)], { filename: name }), ['source_identity_mismatch', search({ listed: 1, mismatch: { name: 1, size: 0, hash: 0 } })]);
    assert.deepEqual(await run([stream(hash('b'), name)], { filename: name, videoSize: size }), ['source_identity_mismatch', search({ listed: 1 })]);
    assert.deepEqual(await run([stream(hash('e'), 'Other.mkv', SIZE)], { filename: name, videoSize: size, videoHash: '0'.repeat(16) }), ['source_fingerprint_mismatch', search({ listed: 1, named: 0, mismatch: { name: 0, size: 0, hash: 1 } })]);
    assert.deepEqual(await run([stream(hash('c'), name)], { filename: name }), ['ok', search({ listed: 1, mismatch: none })]);
    assert.deepEqual(await run([], { filename: name }), ['ok', undefined], 'the pinned source answers without a search');
  } finally { await service.close(); }
});

test('only known counts reach the log line', () => {
  const lines: string[] = [];
  setRequestLogSink(line => lines.push(line));
  try {
    requestLog({ route: 'subtitles', id: 'tt1', outcome: 'source_identity_mismatch', ms: 1, search: { ...search({ tested: name as never, listed: 1e9 }), filename: name, infoHash: hash('a') } as never });
    requestLog({ route: 'subtitles', id: 'tt1', outcome: 'ok', ms: 1, search: { ...search(), provider: `https://example.test/${'d'.repeat(64)}` } as never });
  } finally { setRequestLogSink(line => { process.stdout.write(line + '\n'); }); }
  assert.deepEqual(JSON.parse(lines[0]!).search, search({ tested: 0, listed: 1000 }));
  assert.equal('search' in JSON.parse(lines[1]!), false);
  for (const line of lines) assert.ok(!line.includes(name) && !/[a-f0-9]{40}/.test(line) && !line.includes('http'));
  assert.equal(sourceSearch(null), undefined);
});
