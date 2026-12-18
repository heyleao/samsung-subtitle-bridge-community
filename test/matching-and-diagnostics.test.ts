import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostedState } from '../src/hosted/state.js';
import { HostedService, requestKey, type MediaRequest } from '../src/hosted/service.js';
import { fileKind, requestLog, setRequestLogSink } from '../src/hosted/request-log.js';
import { openSubtitlesHash } from '../src/engine.js';
import { SafeError, type Config, type MediaFile, type SubtitleTrack } from '../src/types.js';

// The engine adapter is TypeScript run directly by Node (type stripping); it needs dist/ built.
const adapter = await import(new URL('../../torrent-engine/adapter.ts', import.meta.url).href);
const name = 'Movie.2026.1080p.WEB.mkv';
const hash = (c: string) => c.repeat(40);
const SIZE = 2 * 1024 ** 3;
const zeros = Buffer.alloc(65536);
const HASH = openSubtitlesHash(zeros, zeros, SIZE);
const stream = (infoHash: string, fileIdx: number, filename: string, videoSize?: number, printed = '2 GB') =>
  ({ infoHash, fileIdx, title: `${filename}\n👤 9 💾 ${printed} ⚙️ Site`, behaviorHints: { filename, ...(videoSize === undefined ? {} : { videoSize }) } });
const provider = (streams: unknown[]) => (async () => new Response(JSON.stringify({ streams }))) as unknown as typeof fetch;
const sources = (streams: unknown[], extra: Record<string, string>) => adapter.torrentioSources('movie', 'tt21357150', extra, provider(streams));

test('a source listed under another name is found by the client hash and size, never without the hash', async () => {
  const listed = [stream(hash('a'), 0, 'Other.Name.2026.mkv', SIZE), stream(hash('b'), 0, 'Small.mkv', 700 * 1024 ** 2), stream(hash('c'), 0, 'Same.size.mp4', SIZE)];
  const found = await sources(listed, { filename: name, videoSize: String(SIZE), videoHash: HASH });
  assert.deepEqual(found.map((s: { infoHash: string; filename: string }) => [s.infoHash, s.filename]), [[hash('a'), 'Other.Name.2026.mkv']]);
  await assert.rejects(sources(listed, { filename: name, videoSize: String(SIZE) }), /exact_source_not_found/, 'size alone is not an identity');
  await assert.rejects(sources(Array.from({ length: 5 }, (_, i) => stream(hash('abcde'[i]!), i, `x${i}.mkv`, SIZE)), { filename: name, videoSize: String(SIZE), videoHash: HASH }), /ambiguous_source/);
});

test('without a filename the hash and size are required, and they pick the candidates', async () => {
  const found = await sources([stream(hash('a'), 0, 'Other.Name.2026.mkv', SIZE)], { videoSize: String(SIZE), videoHash: HASH });
  assert.equal(found.length, 1);
  await assert.rejects(sources([stream(hash('a'), 0, name, SIZE)], {}), /exact_mkv_filename_required/);
  await assert.rejects(sources([stream(hash('a'), 0, name, SIZE)], { videoSize: String(SIZE) }), /exact_mkv_filename_required/);
  await assert.rejects(sources([stream(hash('a'), 0, name, SIZE)], { filename: 'Movie.mp4', videoSize: String(SIZE), videoHash: HASH }), /exact_mkv_filename_required/);
});

test('same-name sources with different printed sizes are told apart by the client size', async () => {
  const listed = [stream(hash('a'), 0, name, undefined, '2 GB'), stream(hash('b'), 0, name, undefined, '4.5 GB')];
  await assert.rejects(sources(listed, { filename: name }), /ambiguous_source/, 'nothing to decide with');
  const found = await sources(listed, { filename: name, videoSize: String(SIZE) });
  assert.deepEqual(found.map((s: { infoHash: string }) => s.infoHash), [hash('a')]);
});

/** Minimal rqbit HTTP API with ranged reads of an all-zero file of the given length. */
function backend(files: Record<string, { name: string; length: number }>) {
  const states = new Map<string, string>(), added: string[] = [];
  const reply = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  const fetcher = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input)), path = url.pathname;
    if (path === '/torrents' && init.method === 'POST') {
      const infoHash = String(init.body).slice(-40); added.push(infoHash); states.set(infoHash, 'paused');
      return reply({ details: { info_hash: infoHash, files: [files[infoHash]] } });
    }
    if (path === '/torrents') return reply({ torrents: [] });
    const [, , infoHash, action] = path.split('/');
    if (action === 'stats') return reply({ state: states.get(infoHash!) });
    if (action === 'start') states.set(infoHash!, 'live');
    if (action === 'delete') states.delete(infoHash!);
    if (action === 'stream') {
      const [start, end] = new Headers(init.headers).get('range')!.slice(6).split('-').map(Number);
      const length = files[infoHash!]!.length, body = files[infoHash!]!.name.startsWith('wrong') ? Buffer.alloc(end! - start! + 1, 1) : Buffer.alloc(end! - start! + 1);
      return new Response(body, { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${length}` } });
    }
    return reply({});
  }) as unknown as typeof fetch;
  return { fetcher, added };
}

test('a source found by size is fingerprinted, and a mismatch moves on to the next candidate', async () => {
  const engine = backend({ [hash('a')]: { name: 'wrong.mkv', length: SIZE }, [hash('b')]: { name: 'Other.Name.2026.mkv', length: SIZE } });
  const service = adapter.createTorrentAdapter({ backend: 'http://127.0.0.1:3030', authorization: 'Basic x', fetcher: engine.fetcher, maxMediaBytes: 8 * 1024 ** 3,
    provider: async () => [{ infoHash: hash('a'), fileIdx: 0, filename: 'wrong.mkv' }, { infoHash: hash('b'), fileIdx: 0, filename: 'Other.Name.2026.mkv' }] });
  const inventory = await service.resolve('movie', 'tt21357150', { filename: name, videoSize: String(SIZE), videoHash: HASH });
  assert.deepEqual(engine.added, [hash('a'), hash('b')]);
  assert.deepEqual(Object.keys(inventory), [hash('b')]);
  await service.close();
  const single = backend({ [hash('a')]: { name: 'wrong.mkv', length: SIZE } });
  const one = adapter.createTorrentAdapter({ backend: 'http://127.0.0.1:3030', authorization: 'Basic x', fetcher: single.fetcher, maxMediaBytes: 8 * 1024 ** 3,
    provider: async () => [{ infoHash: hash('a'), fileIdx: 0, filename: 'wrong.mkv' }] });
  await assert.rejects(one.resolve('movie', 'tt21357150', { videoSize: String(SIZE), videoHash: HASH }), /source_fingerprint_mismatch/, 'a single size candidate is never trusted unverified');
  await one.close();
});

const config = (dir: string): Config => ({ engineUrl: 'http://127.0.0.1:11470', engineMode: 'torrent', publicBaseUrl: 'http://127.0.0.1:7019', bindHost: '127.0.0.1', port: 7019, allowedClients: ['127.0.0.1'], token: 'd'.repeat(64), cacheDirectory: dir, ffmpegPath: '/usr/bin/ffmpeg' });
const file: MediaFile = { engine: 'a'.repeat(40), index: 0, filename: name, size: SIZE, selected: true };
const track: SubtitleTrack = { number: 3, codec: 'S_TEXT/ASS', language: 'pt-BR', lang: 'por', label: 'Portugues', fingerprint: 'f'.repeat(64) };
const clock = (i: number) => `00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`;
const srt = (n: number) => Array.from({ length: n }, (_, i) => `${i + 1}\n${clock(i)},000 --> ${clock(i)},500\nLegenda ${i}\n`).join('\n');
type Ops = ConstructorParameters<typeof HostedService>[2];
async function withService(operations: Ops, run: (service: HostedService, state: HostedState, user: ReturnType<HostedState['createInstallation']>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'matching-'));
  const state = new HostedState(dir), service = new HostedService(config(dir), state, operations);
  try { await run(service, state, state.createInstallation(['eng'])); }
  finally { await service.close(); await rm(dir, { recursive: true }); }
}

test('a request without a filename is keyed and resolved by hash and size; without them it lists nothing', async () => {
  const byHash: MediaRequest = { type: 'movie', id: 'tt21357150', extra: { videoSize: String(SIZE), videoHash: HASH } };
  assert.match(requestKey(byHash), /^[a-f0-9]{64}$/);
  assert.throws(() => requestKey({ ...byHash, extra: { videoSize: String(SIZE) } }), /exact_mkv_filename_required/);
  const seen: MediaRequest[] = [];
  await withService({ resolve: async r => { seen.push(r); return file; }, discover: async () => [track], extract: async () => { throw new SafeError('extraction_cancelled'); } }, async (service, _state, user) => {
    const listed = await service.subtitles(user.installation, byHash, user.token);
    assert.equal(listed.subtitles.length, 1);
    assert.equal(seen[0]!.extra.filename, undefined);
    const diag: { code?: string; tracks?: number } = {};
    assert.deepEqual((await service.subtitles(user.installation, { type: 'movie', id: 'tt21357150', extra: {} }, user.token, diag)).subtitles, []);
    assert.equal(diag.code, 'exact_mkv_filename_required');
  });
});

test('a cold complete caption is answered with its preview before the TV gives up, and finished in the background', async () => {
  let finish!: () => void; const gate = new Promise<void>(yes => { finish = yes; });
  await withService({
    resolve: async () => file, discover: async () => [track],
    extract: async (_f, _c, _t, _p, preview) => { await preview!(srt(24)); await gate; return { text: srt(300), cues: 300, elapsedMs: 1, reads: { bytes: 1, requests: 1 }, resumedEntries: 0, track: { number: 3, language: 'por' } }; },
  }, async (service, state, user) => {
    const listed = await service.subtitles(user.installation, { type: 'movie', id: 'tt21357150', extra: { filename: name } }, user.token);
    const [, catalogKey, key] = new URL(listed.subtitles[0]!.url).pathname.match(/subtitle\/([a-f0-9]{64})\/([a-f0-9]{64})\.srt$/)!;
    const first = await service.deliver(user.installation, catalogKey!, key!, 50);
    assert.equal(first?.partial, true);
    assert.equal(first!.text.split('\n\n').filter(Boolean).length, 24);
    finish();
    for (let i = 0; i < 50 && await state.read(key!) === null; i++) await new Promise(yes => setTimeout(yes, 10));
    const second = await service.deliver(user.installation, catalogKey!, key!, 50);
    assert.equal(second?.partial, false);
    assert.equal(second!.text.split('\n\n').filter(Boolean).length, 300);
    const metrics = (state.telemetry().measurements as unknown as { metric: string }[]).map(m => m.metric);
    assert.ok(metrics.includes('delivery_preview'));
  });
});

test('the request log carries the media id, outcome and timing, never names, hashes or tokens', () => {
  const lines: string[] = [];
  setRequestLogSink(line => lines.push(line));
  try {
    requestLog({ route: 'subtitles', id: 'tt21357150', outcome: 'exact_source_not_found', ms: 12.6, tracks: 0, ext: fileKind(name), has: { filename: true, size: false, hash: false } });
    requestLog({ route: 'caption', id: `${name}?token=${'d'.repeat(64)}`, outcome: 'Some message with /path', ms: -1 });
  } finally { setRequestLogSink(line => { process.stdout.write(line + '\n'); }); }
  const [a, b] = lines.map(line => JSON.parse(line));
  assert.equal(a.id, 'tt21357150'); assert.equal(a.outcome, 'exact_source_not_found'); assert.equal(a.ms, 13); assert.equal(a.ext, 'mkv');
  assert.deepEqual(a.has, { filename: true, size: false, hash: false });
  assert.match(a.t, /^\d{4}-\d\d-\d\dT/);
  assert.equal(b.id, 'invalid'); assert.equal(b.outcome, 'unclassified'); assert.equal(b.ms, 0);
  for (const line of lines) { assert.ok(!line.includes(name)); assert.ok(!/[a-f0-9]{40}/.test(line)); }
  assert.equal(fileKind(undefined), 'none'); assert.equal(fileKind('a.mp4'), 'other');
});
