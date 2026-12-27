import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostedState } from '../src/hosted/state.js';
import { HostedService, episodeKey, type MediaRequest, type RequestDiagnostics } from '../src/hosted/service.js';
import { type Config, type MediaFile, type SubtitleTrack } from '../src/types.js';

const track: SubtitleTrack = { number: 3, codec: 'S_TEXT/UTF8', language: 'por', lang: 'por', label: 'Português', fingerprint: 'f'.repeat(64) };
const name = (n: number) => `Show S01E${String(n).padStart(2, '0')}.mkv`;
/** What the TV sends for one episode: the file name first, then name, size and hash seconds later. */
const first = (n: number): MediaRequest => ({ type: 'series', id: `tt1234567:1:${n}`, extra: { filename: name(n) } });
const second = (n: number): MediaRequest => ({ type: 'series', id: `tt1234567:1:${n}`, extra: { filename: name(n), videoSize: String(1024 ** 3 + n), videoHash: n.toString(16).padStart(16, '0') } });

async function hosted(resolveMs = 0) {
  let now = Date.now(), resolved = 0;
  const dir = await mkdtemp(join(tmpdir(), 'episode-'));
  const state = new HostedState(dir, () => now);
  const config: Config = { engineUrl: 'http://127.0.0.1:11470', engineMode: 'torrent', publicBaseUrl: 'http://127.0.0.1:7019', bindHost: '127.0.0.1', port: 7019, allowedClients: ['127.0.0.1'], token: 'd'.repeat(64), cacheDirectory: dir, ffmpegPath: '/usr/bin/ffmpeg', maxConcurrentExtractions: 1, requestTimeoutMs: 30000, cacheTtlHours: 24, maxCacheBytes: 1024 ** 3 } as Config;
  const service = new HostedService(config, state, {
    resolve: async (request: MediaRequest) => { resolved++; if (resolveMs) await new Promise(r => setTimeout(r, resolveMs)); return { engine: 'b'.repeat(40), index: 0, filename: request.extra.filename!, size: 1024 ** 3, selected: true } as MediaFile; },
    discover: async () => [track],
    extract: async () => { throw new Error('unused'); },
    release: async () => {},
  });
  const user = state.createInstallation(['por']);
  const ask = async (request: MediaRequest, who = user) => { const diag: RequestDiagnostics = {}; const r = await service.subtitles(who.installation, request, who.token, diag).catch(e => ({ subtitles: [], error: e })); return { listed: r.subtitles.length, code: diag.code }; };
  return { state, user, ask, resolved: () => resolved, later: (ms: number) => { now += ms; }, close: async () => { await service.close(); await rm(dir, { recursive: true }); } };
}

test('the TV\'s two requests for one episode are one search: six episodes fit in an hour, not three', async () => {
  const s = await hosted();
  try {
    for (let n = 1; n <= 6; n++) {
      assert.deepEqual(await s.ask(first(n)), { listed: 1, code: undefined }, `episode ${n}, name only`);
      s.later(9000);
      assert.deepEqual(await s.ask(second(n)), { listed: 1, code: undefined }, `episode ${n}, with size and hash`);
    }
    assert.equal(s.resolved(), 12, 'both requests still searched; only the charge is shared');
    // Abuse stays bounded: a seventh distinct episode is refused, and lists nothing.
    assert.deepEqual(await s.ask(first(7)), { listed: 0, code: 'rate_limited' });
    assert.equal(s.resolved(), 12, 'a spent limit does not reach the engine');
  } finally { await s.close(); }
});

test('the free repeat is used once per episode and expires after ten minutes', async () => {
  const s = await hosted();
  try {
    await s.ask(first(1));                          // charged: 1
    await s.ask(second(1));                         // free
    await s.ask({ ...second(1), extra: { ...second(1).extra, videoHash: 'ffffffffffffffff' } }); // charged: 2
    await s.ask(first(2));                          // charged: 3
    s.later(10 * 60000 + 1);
    await s.ask(second(2));                         // window over: charged: 4
    for (let n = 3; n <= 4; n++) await s.ask(first(n)); // charged: 5, 6
    assert.deepEqual(await s.ask(first(5)), { listed: 0, code: 'rate_limited' });
  } finally { await s.close(); }
});

test('cached episodes cost nothing, and one installation\'s episode is not free for another', async () => {
  const s = await hosted();
  try {
    await s.ask(first(1));
    for (let i = 0; i < 20; i++) assert.equal((await s.ask(first(1))).listed, 1);
    assert.equal(s.resolved(), 1, 'served from the cache');
    const other = s.state.createInstallation(['por']);
    assert.notEqual(episodeKey(s.user.installation.id, first(1)), episodeKey(other.installation.id, first(1)));
    assert.equal(episodeKey('a', first(1)), episodeKey('a', second(1)), 'size and hash do not change the episode');
  } finally { await s.close(); }
});

test('the second request is free even while the first is still searching', async () => {
  const s = await hosted(300);
  try {
    const both = await Promise.all([s.ask(first(1)), new Promise(r => setTimeout(r, 50)).then(() => s.ask(second(1)))]);
    assert.deepEqual(both, [{ listed: 1, code: undefined }, { listed: 1, code: undefined }]);
    for (let n = 2; n <= 6; n++) assert.deepEqual(await s.ask(first(n)), { listed: 1, code: undefined }, `episode ${n} still fits`);
    assert.equal((await s.ask(first(7))).code, 'rate_limited');
  } finally { await s.close(); }
});
