import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSubtitlesHash } from '../src/engine.js';
import { HostedState } from '../src/hosted/state.js';
import { HostedService } from '../src/hosted/service.js';
import { sourceSearch } from '../src/source-search.js';
import { SafeError, type Config, type MediaFile } from '../src/types.js';

const adapter = await import(new URL('../../torrent-engine/adapter.ts', import.meta.url).href);
const name = 'Show.S01E02.1080p.WEB.x265-GRP.mkv', SIZE = 2 * 1024 ** 3, hash = (n: number) => n.toString(16).padStart(40, '0');
const zeros = Buffer.alloc(65536), HASH = openSubtitlesHash(zeros, zeros, SIZE);
type Files = { name: string; length: number }[];
const bare = (n: number, title: string, seeds: number | null = 5, size = '2 GB') => ({ infoHash: hash(n), title: `${title}\n${seeds === null ? '' : `👤 ${seeds} `}💾 ${size} ⚙️ Site`, behaviorHints: {} });
const listed = (n: number, filename: string, videoSize?: number) => ({ ...bare(n, filename), fileIdx: 0, behaviorHints: { filename, ...(videoSize ? { videoSize } : {}) } });

/** rqbit and provider stand-in; a torrent without files never answers a metadata request. */
function setup(streams: unknown[], torrents: Record<string, Files>, wait = 0) {
  const looked: string[] = [], added: string[] = [], states = new Map<string, string>();
  let parallel = 0, peak = 0;
  const reply = (value: unknown) => new Response(JSON.stringify(value));
  const fetcher = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.protocol === 'https:') return reply({ streams });
    if (url.pathname === '/torrents' && init.method === 'POST') {
      const h = String(init.body).slice(-40), details = { info_hash: h, files: torrents[h] };
      if (url.searchParams.get('list_only') === 'true') {
        looked.push(h); peak = Math.max(peak, ++parallel);
        try {
          await new Promise<void>((yes, no) => { if (torrents[h]) setTimeout(yes, wait); init.signal!.addEventListener('abort', () => no(init.signal!.reason)); });
          return reply({ id: null, details });
        } finally { parallel--; }
      }
      added.push(h); states.set(h, 'paused'); return reply({ details });
    }
    if (url.pathname === '/torrents') return reply({ torrents: [] });
    const [, , h, action, index] = url.pathname.split('/');
    if (action === 'stats') return reply({ state: states.get(h!) });
    if (action === 'start') states.set(h!, 'live');
    if (action === 'stream') { const [a, b] = new Headers(init.headers).get('range')!.slice(6).split('-').map(Number); return new Response(Buffer.alloc(b! - a! + 1), { status: 206, headers: { 'content-range': `bytes ${a}-${b}/${torrents[h!]![Number(index)]!.length}` } }); }
    return reply({});
  }) as unknown as typeof fetch;
  const service = adapter.createTorrentAdapter({ backend: 'http://127.0.0.1:3030', authorization: 'Basic x', fetcher, maxMediaBytes: 8 * 1024 ** 3 });
  const run = async (extra: object = { filename: name }, hint: object = {}) => {
    const trace = adapter.newTrace();
    const result = await service.resolve('series', 'tt1:1:2', extra, hint, trace).then((inventory: object) => Object.keys(inventory)[0], (error: { code: string }) => error.code);
    const { ms: _ms, ...metadata } = trace.metadata ?? {};
    return { result, trace, metadata: trace.metadata ? metadata : undefined };
  };
  return { service, run, looked, added, peak: () => peak };
}
const counts = (eligible: number, looked_up: number, resolved: number, cached: number, timed_out: number, matched: number) => ({ eligible, looked_up, resolved, cached, timed_out, matched });

test('a file inside a torrent listed without its files is found by exact name, and the list is remembered', async () => {
  const s = setup([bare(1, 'Show Season 1'), bare(2, 'Other'), listed(3, 'Else.mkv')], { [hash(1)]: [{ name: 'Show/S01E01.mkv', length: 5 }, { name: 'Show/' + name, length: SIZE }], [hash(2)]: [{ name: 'x.mp4', length: 9 }] });
  const first = await s.run();
  assert.equal(first.result, hash(1));
  assert.deepEqual(first.metadata, counts(2, 2, 2, 0, 0, 1));
  assert.deepEqual(s.added, [hash(1)], 'only the matching torrent is opened');
  const again = await s.run({ filename: name, videoSize: String(SIZE) });
  assert.equal(again.result, hash(1));
  assert.deepEqual(again.metadata, counts(2, 2, 0, 2, 0, 1));
  assert.equal(s.looked.length, 2);
  await s.service.close();
});

test('file lists are read only when nothing listed matches, and never to reopen a chosen source', async () => {
  const direct = setup([bare(1, name), listed(3, name)], { [hash(1)]: [{ name, length: SIZE }], [hash(3)]: [{ name, length: SIZE }] });
  assert.deepEqual([(await direct.run()).result, direct.looked], [hash(3), []]);
  await direct.service.close();
  const prefer = setup([bare(1, name)], { [hash(1)]: [{ name, length: SIZE }] });
  assert.deepEqual([(await prefer.run(undefined, { prefer: hash(1) })).result, prefer.looked], ['exact_source_not_found', []]);
  assert.deepEqual([(await prefer.run(undefined, { known: { infoHash: hash(1), fileIdx: 0, filename: name, size: SIZE } })).result, prefer.looked], [hash(1), []]);
  await prefer.service.close();
  // A listed source that turns out to be another file does not end the search.
  const wrong = setup([bare(1, name), listed(3, name)], { [hash(1)]: [{ name, length: SIZE }], [hash(3)]: [{ name: 'renamed.mkv', length: SIZE }] });
  const found = await wrong.run();
  assert.equal(found.result, hash(1)); assert.equal(found.trace.mismatch.name, 1);
  await wrong.service.close();
});

test('at most four seeded torrents are asked, the likeliest first, at once and within the time budget', async () => {
  const s = setup([bare(1, 'Unrelated', 900), bare(2, name, 0), bare(3, 'Show S01E02 1080p WEB x265-GRP', 1), bare(4, 'Show S01E02 720p', 3), bare(5, 'Show S01E02', 2), bare(6, 'Show pack', 1), bare(7, 'Show', null), bare(3, 'Show S01E02 1080p WEB x265-GRP', 1)], {});
  const started = performance.now(), found = await s.run(), elapsed = performance.now() - started;
  assert.equal(found.result, 'exact_source_not_found');
  assert.deepEqual(found.metadata, counts(6, 4, 0, 0, 4, 0));
  assert.deepEqual(s.looked.slice(0, 3), [hash(3), hash(4), hash(5)]);
  assert.equal(s.looked.length, 4); assert.equal(s.peak(), 4);
  assert.ok(elapsed > 3000 && elapsed < 5500, String(elapsed));
  // The TV asks again seconds later: swarms that just failed are not asked twice.
  const again = performance.now();
  assert.deepEqual((await s.run()).metadata, counts(6, 4, 0, 4, 0, 0));
  assert.ok(performance.now() - again < 1000); assert.equal(s.looked.length, 4); assert.deepEqual(s.added, []);
  await s.service.close();
});

test('name and size together end the wait for slower swarms', async () => {
  const s = setup([bare(1, name), bare(2, name)], { [hash(1)]: [{ name, length: SIZE }] });
  const started = performance.now(), found = await s.run({ filename: name, videoSize: String(SIZE) });
  assert.equal(found.result, hash(1)); assert.deepEqual(found.metadata, counts(2, 2, 1, 0, 0, 1));
  assert.ok(performance.now() - started < 2000);
  await s.service.close();
});

test('identity rules are unchanged: size must agree, the size alone needs the hash, and encodes sharing a name are ambiguous', async () => {
  const other = setup([bare(1, name)], { [hash(1)]: [{ name, length: SIZE + 1 }, { name: 'Other.name.mkv', length: SIZE }] });
  assert.equal((await other.run({ filename: name, videoSize: String(SIZE) })).result, 'exact_source_not_found');
  assert.equal((await other.run({ filename: name, videoSize: String(SIZE), videoHash: HASH })).result, hash(1), 'found by size and confirmed by hash');
  const wrong = await other.run({ filename: name, videoSize: String(SIZE), videoHash: '0'.repeat(16) });
  assert.equal(wrong.result, 'source_fingerprint_mismatch');
  await other.service.close();
  const encodes = setup([bare(1, name), bare(2, name)], { [hash(1)]: [{ name, length: SIZE }], [hash(2)]: [{ name, length: SIZE / 2 }] });
  assert.equal((await encodes.run()).result, 'ambiguous_source'); assert.deepEqual(encodes.added, []);
  await encodes.service.close();
});

test('a dead swarm found this way is skipped, and reported as unavailable when it was the only one', async () => {
  const s = setup([bare(1, name), bare(2, name)], { [hash(1)]: [{ name, length: SIZE }], [hash(2)]: [{ name, length: SIZE }] });
  assert.equal((await s.run(undefined, { exclude: [hash(1)] })).result, hash(2));
  assert.equal((await s.run(undefined, { exclude: [hash(1), hash(2)] })).result, 'source_swarm_unavailable');
  await s.service.close();
});

test('counts are sanitized, and extraction reopens a source found this way directly', async () => {
  const counted = { eligible: 9, looked_up: 4, resolved: 2, cached: 1, timed_out: 1, matched: 1, ms: 812 };
  const search = sourceSearch({ provider: 'torrentio', metadata: { ...counted, infoHash: hash(1), title: name } })!;
  assert.deepEqual(search.metadata, counted);
  assert.equal(sourceSearch({ provider: 'torrentio', metadata: { ms: name } })!.metadata!.ms, 0);
  assert.equal('metadata' in sourceSearch({ provider: 'torrentio' })!, false);
  const dir = await mkdtemp(join(tmpdir(), 'unlisted-')), hints: unknown[] = [], file: MediaFile = { engine: hash(1), index: 1, filename: name, size: SIZE, selected: true };
  const config: Config = { engineUrl: 'http://127.0.0.1:11470', engineMode: 'torrent', publicBaseUrl: 'http://127.0.0.1:7019', bindHost: '127.0.0.1', port: 7019, allowedClients: ['127.0.0.1'], token: 'd'.repeat(64), cacheDirectory: dir, ffmpegPath: '/usr/bin/ffmpeg' };
  const state = new HostedState(dir), service = new HostedService(config, state, {
    resolve: async (_request, hint, searched) => { hints.push(hint); searched?.(search); return file; },
    discover: async () => [{ number: 1, codec: 'S_TEXT/UTF8', language: 'eng', lang: 'eng', label: 'English', fingerprint: 'f'.repeat(64) }],
    extract: async () => { throw new SafeError('extraction_cancelled'); },
  });
  try {
    const user = state.createInstallation(['fra']), list = await service.subtitles(user.installation, { type: 'series', id: 'tt1:1:2', extra: { filename: name } }, user.token);
    const [, catalog, key] = new URL(list.subtitles[0]!.url).pathname.match(/subtitle\/([a-f0-9]{64})\/([a-f0-9]{64})\.srt$/)!;
    await assert.rejects(service.caption(user.installation, catalog!, key!));
    assert.deepEqual(hints, [undefined, { prefer: hash(1), known: file }]);
  } finally { await service.close(); await rm(dir, { recursive: true }); }
});
