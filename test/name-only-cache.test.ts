import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostedState } from '../src/hosted/state.js';
import { HostedService, type MediaRequest, type RequestDiagnostics } from '../src/hosted/service.js';
import { SafeError, type Config, type MediaFile, type SubtitleTrack } from '../src/types.js';

const track: SubtitleTrack = { number: 3, codec: 'S_TEXT/UTF8', language: 'por', lang: 'por', label: 'Português', fingerprint: 'f'.repeat(64) };
const name = 'One Piece 1096.mkv';
const nameOnly: MediaRequest = { type: 'series', id: 'tt0388629:21:96', extra: { filename: name } };
const full = (size: number, hash: string): MediaRequest => ({ type: 'series', id: 'tt0388629:21:96', extra: { filename: name, videoSize: String(size), videoHash: hash } });

/** Three torrents share the name, as on the beta: the name alone is ambiguous for the engine. */
async function hosted(tracks: SubtitleTrack[] = [track]) {
  const dir = await mkdtemp(join(tmpdir(), 'name-only-'));
  const state = new HostedState(dir);
  let resolved = 0;
  const config = { engineUrl: 'http://127.0.0.1:11470', engineMode: 'torrent', publicBaseUrl: 'http://127.0.0.1:7019', bindHost: '127.0.0.1', port: 7019, allowedClients: ['127.0.0.1'], token: 'd'.repeat(64), cacheDirectory: dir, ffmpegPath: '/usr/bin/ffmpeg', maxConcurrentExtractions: 1, requestTimeoutMs: 30000, cacheTtlHours: 24, maxCacheBytes: 1024 ** 3 } as Config;
  const service = new HostedService(config, state, {
    resolve: async (request: MediaRequest) => {
      resolved++;
      if (!request.extra.videoSize) throw new SafeError('ambiguous_source');
      return { engine: request.extra.videoHash!.padEnd(40, 'a').slice(0, 40), index: 0, filename: name, size: Number(request.extra.videoSize), selected: true } as MediaFile;
    },
    discover: async () => tracks,
    extract: async () => { throw new Error('unused'); },
    release: async () => {},
  });
  const user = state.createInstallation(['por']);
  const ask = async (request: MediaRequest) => {
    const diag: RequestDiagnostics = {};
    const r = await service.subtitles(user.installation, request, user.token, diag);
    return { listed: r.subtitles.length, urls: r.subtitles.map(s => s.url), code: diag.code, hit: diag.hit };
  };
  return { state, ask, resolved: () => resolved, close: async () => { await service.close(); await rm(dir, { recursive: true }); } };
}

test('a name-only request reuses the one ready subtitle of that episode and name', async () => {
  const s = await hosted();
  try {
    const first = await s.ask(full(1024 ** 3, '0123456789abcdef'));
    assert.equal(first.listed, 1);
    const again = await s.ask(nameOnly);
    assert.deepEqual([again.listed, again.code, again.hit], [1, undefined, 'name_only_cache_hit']);
    assert.deepEqual(again.urls, first.urls, 'the same caption as the full request');
    assert.equal(s.resolved(), 1, 'nothing new searched on the name alone');
  } finally { await s.close(); }
});

test('with two ready subtitles for the same name, a name-only request lists nothing', async () => {
  const s = await hosted();
  try {
    await s.ask(full(1024 ** 3, '0123456789abcdef'));
    await s.ask(full(1024 ** 3 + 7, 'fedcba9876543210'));
    const again = await s.ask(nameOnly);
    assert.deepEqual([again.listed, again.code, again.hit], [0, 'ambiguous_source', undefined]);
  } finally { await s.close(); }
});

test('a file without subtitles is not reused, and nothing is extracted on the name alone', async () => {
  const s = await hosted([]);
  try {
    await s.ask(full(1024 ** 3, '0123456789abcdef'));
    const again = await s.ask(nameOnly);
    assert.deepEqual([again.listed, again.code, again.hit], [0, 'ambiguous_source', undefined]);
  } finally { await s.close(); }
});

test('catalogs made before the name index are found once and indexed', async () => {
  const s = await hosted();
  try {
    await s.ask(full(1024 ** 3, '0123456789abcdef'));
    // As on the beta today: the catalog exists, the index does not.
    (s.state as unknown as { db: { prepare: (sql: string) => { run: () => void } } }).db.prepare("DELETE FROM catalogs WHERE key LIKE 'name-alias-v1:%'").run();
    const again = await s.ask(nameOnly);
    assert.deepEqual([again.listed, again.hit], [1, 'name_only_cache_hit']);
    assert.equal(s.resolved(), 1);
  } finally { await s.close(); }
});
