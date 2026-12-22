import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { discoverTracks } from '../src/extractor.js';
import { HostedState } from '../src/hosted/state.js';
import { HostedService, requestKey, type MediaRequest, type RequestDiagnostics } from '../src/hosted/service.js';
import { requestLog, setRequestLogSink } from '../src/hosted/request-log.js';
import { SafeError, type Config, type MediaFile, type SubtitleTrack } from '../src/types.js';

// --- A minimal Matroska file: EBML header, then a segment with SeekHead, Info, Tracks and, far away, Cues.
const hex = (id: string) => Buffer.from(id, 'hex');
const size = (n: number) => { const b = Buffer.alloc(8); b[0] = 0x01; b.writeUIntBE(n, 2, 6); return b; };
const el = (id: string, ...children: Buffer[]) => { const body = Buffer.concat(children); return Buffer.concat([hex(id), size(body.length), body]); };
const uint = (id: string, n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return el(id, b); };
const text = (id: string, value: string) => el(id, Buffer.from(value));
const MiB = 1024 ** 2, FILE_SIZE = 8 * MiB, CUES_AT = 6 * MiB;

type Track = { codec: string; language?: string };
function mkv(tracks: Track[], options: { seekCues?: boolean } = {}) {
  const header = el('1a45dfa3', text('4282', 'matroska'), uint('4287', 4), uint('4285', 2));
  const segmentHeader = Buffer.concat([hex('18538067'), Buffer.from('01ffffffffffffff', 'hex')]);
  const dataStart = header.length + segmentHeader.length;
  const seekHead = (tracksAt: number) => el('114d9b74',
    el('4dbb', el('53ab', hex('1654ae6b')), uint('53ac', tracksAt)),
    ...(options.seekCues === false ? [] : [el('4dbb', el('53ab', hex('1c53bb6b')), uint('53ac', CUES_AT - dataStart))]));
  const info = el('1549a966', uint('2ad7b1', 1000000));
  const entries = el('1654ae6b', ...tracks.map((track, i) => el('ae', uint('d7', i + 1), uint('73c5', i + 1), uint('83', 0x11), text('86', track.codec), ...(track.language ? [text('22b59c', track.language)] : []))));
  const head = Buffer.concat([header, segmentHeader, seekHead(seekHead(0).length + info.length), info, entries]);
  // A cue without a relative position: listed text tracks cannot be read directly from it.
  const cues = el('1c53bb6b', el('bb', uint('b3', 0), el('b7', uint('f7', 1), uint('f1', 0))));
  const file = Buffer.alloc(FILE_SIZE);
  head.copy(file, 0); cues.copy(file, CUES_AT);
  return file;
}

/** Serves one file by byte ranges and remembers the furthest byte asked for. */
async function serve(data: Buffer) {
  const asked: [number, number][] = [];
  const server = createServer((request, response) => {
    const range = request.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
    if (!range) { response.writeHead(416).end(); return; }
    const start = Number(range[1]), end = Math.min(Number(range[2]), data.length - 1);
    asked.push([start, end]);
    response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 }).end(data.subarray(start, end + 1));
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const config = { engineUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, engineMode: 'stremio' } as Config;
  const file: MediaFile = { engine: 'a'.repeat(40), index: 0, filename: 'Movie.mkv', size: data.length, selected: true };
  return { config, file, furthest: () => Math.max(...asked.map(([, end]) => end)), close: () => new Promise<void>(yes => server.close(() => yes())) };
}

test('a file with no text subtitle track is classified from its track list, without reading the index at the end', async () => {
  for (const [tracks, reason] of [[[{ codec: 'S_HDMV/PGS', language: 'por' }, { codec: 'S_VOBSUB' }], 'image_only'], [[], 'no_subtitles']] as const) {
    const source = await serve(mkv([...tracks]));
    try {
      const found = await discoverTracks(source.file, source.config);
      assert.deepEqual([[...found], found.empty], [[], reason]);
      assert.ok(source.furthest() < MiB, `read up to byte ${source.furthest()}`);
    } finally { await source.close(); }
  }
});

test('text tracks still need the index: missing, or without direct positions', async () => {
  const unseekable = await serve(mkv([{ codec: 'S_TEXT/UTF8', language: 'por' }], { seekCues: false }));
  try { await assert.rejects(discoverTracks(unseekable.file, unseekable.config), (error: unknown) => error instanceof SafeError && error.code === 'indexed_subtitles_required'); }
  finally { await unseekable.close(); }
  const unindexed = await serve(mkv([{ codec: 'S_TEXT/UTF8', language: 'por' }, { codec: 'S_HDMV/PGS' }]));
  try {
    const found = await discoverTracks(unindexed.file, unindexed.config);
    assert.deepEqual([[...found], found.empty], [[], 'unindexed']);
    assert.ok(unindexed.furthest() >= CUES_AT, 'the index was read');
  } finally { await unindexed.close(); }
});

// --- The hosted service around discovery.
const file: MediaFile = { engine: 'b'.repeat(40), index: 0, filename: 'Episode.mkv', size: 1024 ** 3, selected: true };
const request: MediaRequest = { type: 'series', id: 'tt1234567:1:1', extra: { filename: 'Episode.mkv' } };
const english: SubtitleTrack = { number: 3, codec: 'S_TEXT/UTF8', language: 'eng', lang: 'eng', label: 'English', fingerprint: 'e'.repeat(64) };

async function hosted(discover: () => Promise<SubtitleTrack[]>) {
  let now = Date.now();
  const dir = await mkdtemp(join(tmpdir(), 'empty-'));
  const state = new HostedState(dir, () => now);
  const calls = { discover: 0, release: 0 };
  const config: Config = { engineUrl: 'http://127.0.0.1:11470', engineMode: 'torrent', publicBaseUrl: 'http://127.0.0.1:7019', bindHost: '127.0.0.1', port: 7019, allowedClients: ['127.0.0.1'], token: 'd'.repeat(64), cacheDirectory: dir, ffmpegPath: '/usr/bin/ffmpeg' };
  const service = new HostedService(config, state, {
    resolve: async () => file,
    discover: async () => { calls.discover++; return discover(); },
    extract: async () => { throw new SafeError('extraction_cancelled'); },
    release: async () => { calls.release++; },
  });
  const list = async (languages: string[] = ['por']) => {
    const user = state.createInstallation(languages), diag: RequestDiagnostics = {};
    const result = await service.subtitles(user.installation, request, user.token, diag);
    return { listed: result.subtitles.length, gap: diag.gap };
  };
  return { state, calls, list, later: (ms: number) => { now += ms; }, close: async () => { await service.close(); await rm(dir, { recursive: true }); } };
}

test('a file without usable subtitles releases its torrent at once and is answered from the cache afterwards', async () => {
  const s = await hosted(async () => Object.assign([], { empty: 'image_only' as const }));
  try {
    assert.deepEqual(await s.list(), { listed: 0, gap: 'image_only' });
    assert.deepEqual(s.calls, { discover: 1, release: 1 });
    s.later(47 * 3600000);
    assert.deepEqual(await s.list(), { listed: 0, gap: 'image_only' });
    assert.deepEqual(s.calls, { discover: 1, release: 1 });
  } finally { await s.close(); }
});

test('an MKV without an index is a cached empty result for six hours, then read again', async () => {
  const s = await hosted(async () => { throw new SafeError('indexed_subtitles_required'); });
  try {
    assert.deepEqual(await s.list(), { listed: 0, gap: 'unindexed' });
    assert.deepEqual(s.calls, { discover: 1, release: 1 });
    s.later(5 * 3600000);
    assert.deepEqual(await s.list(), { listed: 0, gap: 'unindexed' });
    assert.equal(s.calls.discover, 1);
    s.later(3600000 + 1);
    assert.deepEqual(await s.list(), { listed: 0, gap: 'unindexed' });
    assert.deepEqual(s.calls, { discover: 2, release: 2 });
  } finally { await s.close(); }
});

test('tracks only in other languages are listed and kept open; the log says why the viewer\'s language is missing', async () => {
  const s = await hosted(async () => [english]);
  try {
    assert.deepEqual(await s.list(), { listed: 1, gap: 'no_user_language' });
    assert.deepEqual(await s.list(['eng']), { listed: 1, gap: undefined });
    assert.deepEqual(await s.list(['all']), { listed: 1, gap: undefined });
    assert.equal(s.calls.release, 0);
  } finally { await s.close(); }
});

test('empty results stored before this change are reported as unclassified', async () => {
  const s = await hosted(async () => [english]);
  try {
    s.state.saveCatalog(requestKey(request), { file, tracks: [], request });
    assert.deepEqual(await s.list(), { listed: 0, gap: 'empty_unclassified' });
    assert.equal(s.calls.discover, 0);
  } finally { await s.close(); }
});

test('the request log keeps only known reasons', () => {
  const lines: string[] = [];
  setRequestLogSink(line => lines.push(line));
  try {
    for (const gap of ['image_only', 'no_user_language', 'Episode.mkv']) requestLog({ route: 'subtitles', id: 'tt1234567:1:1', outcome: 'ok', ms: 1, tracks: 0, gap });
  } finally { setRequestLogSink(line => { process.stdout.write(line + '\n'); }); }
  assert.deepEqual(lines.map(line => JSON.parse(line).gap), ['image_only', 'no_user_language', undefined]);
});
