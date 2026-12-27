import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostedState, errorCode } from '../src/hosted/state.js';
import { HostedService, type MediaRequest } from '../src/hosted/service.js';
import { SafeError, type Config, type MediaFile, type SubtitleTrack } from '../src/types.js';

const file: MediaFile = { engine: 'a'.repeat(40), index: 0, filename: 'Episode 01.mkv', size: 1000, selected: true };
const track: SubtitleTrack = { number: 3, codec: 'S_TEXT/ASS', language: 'pt-BR', lang: 'por', label: 'Portugues', fingerprint: 'f'.repeat(64) };
const request: MediaRequest = { type: 'series', id: 'tt1234567:1:1', extra: { filename: 'Episode 01.mkv', videoSize: '1000' } };
const config = (dir: string): Config => ({ engineUrl: 'http://127.0.0.1:11470', engineMode: 'torrent', publicBaseUrl: 'http://127.0.0.1:7019', bindHost: '127.0.0.1', port: 7019, allowedClients: ['127.0.0.1'], token: 'd'.repeat(64), cacheDirectory: dir, ffmpegPath: '/usr/bin/ffmpeg' });
const unused = async (): Promise<never> => { throw Error('must_not_run'); };
/** Actionable catalog failures come back as a single notice subtitle instead of an error. */
const notice = async (listing: Promise<{ subtitles: { id: string }[] }>) => { const { subtitles } = await listing; assert.equal(subtitles.length, 1); return subtitles[0]!.id; };
type ErrorRow = { metric: string; phase: string; code: string; count: number };
const errors = (state: HostedState) => (state.telemetry().errors as unknown as ErrorRow[]).map(({ metric, phase, code, count }) => ({ metric, phase, code, count: Number(count) }));

async function withService(operations: ConstructorParameters<typeof HostedService>[2], run: (service: HostedService, state: HostedState, user: ReturnType<HostedState['createInstallation']>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'telemetry-'));
  const state = new HostedState(dir), service = new HostedService(config(dir), state, operations);
  try { await run(service, state, state.createInstallation(['por'])); }
  finally { await service.close(); await rm(dir, { recursive: true }); }
}

test('error codes never carry messages, paths or media names', () => {
  assert.equal(errorCode(new SafeError('rate_limited')), 'rate_limited');
  assert.equal(errorCode(new SafeError('Episode 01.mkv not found')), 'unclassified');
  assert.equal(errorCode(new Error('/data/Episode 01.mkv')), 'unclassified');
  assert.equal(errorCode(Object.assign(new Error('x'), { name: 'TimeoutError' })), 'timeout');
  assert.equal(errorCode('plain string'), 'unclassified');
});

test('catalog failures are attributed to the phase and code that raised them', async () => {
  await withService({ resolve: async () => { throw new SafeError('exact_source_not_found'); }, discover: unused, extract: unused }, async (service, state, user) => {
    assert.equal(await notice(service.subtitles(user.installation, request, user.token)), 'ssb-notice-exact_source_not_found');
    assert.deepEqual(errors(state), [{ metric: 'catalog_error', phase: 'resolve', code: 'exact_source_not_found', count: 1 }]);
  });
  await withService({ resolve: async () => file, discover: async () => { throw Object.assign(new Error('secret path'), { name: 'TimeoutError' }); }, extract: unused }, async (service, state, user) => {
    assert.equal(await notice(service.subtitles(user.installation, request, user.token)), 'ssb-notice-slow_swarm');
    assert.deepEqual(errors(state), [{ metric: 'catalog_error', phase: 'discover', code: 'timeout', count: 1 }]);
  });
  // Seen on the beta: a torrent whose metadata never arrives fails the add as a backend error.
  await withService({ resolve: async () => { throw new SafeError('torrent_backend_unavailable'); }, discover: unused, extract: unused }, async (service, _state, user) => {
    assert.equal(await notice(service.subtitles(user.installation, request, user.token)), 'ssb-notice-slow_swarm');
  });
});

test('rate limits, invalid requests and queue rejections are no longer invisible', async () => {
  await withService({ resolve: async () => { throw new SafeError('exact_source_not_found'); }, discover: unused, extract: unused }, async (service, state, user) => {
    for (let episode = 1; episode <= 13; episode++) {
      const { subtitles } = await service.subtitles(user.installation, { ...request, id: `tt1234567:1:${episode}` }, user.token);
      if (episode <= 12) assert.deepEqual(subtitles.map(s => s.id), ['ssb-notice-exact_source_not_found']);
      else assert.deepEqual(subtitles, [], 'a spent limit lists nothing');
    }
    // Nothing extractable: an empty list, not a notice entry; still counted in telemetry.
    assert.deepEqual((await service.subtitles(user.installation, { ...request, extra: { filename: 'Episode 01.mp4' } }, user.token)).subtitles, []);
    const rows = errors(state);
    // Failed searches are bounded at twelve per hour by their own limit, apart from the six catalogs.
    assert.deepEqual(rows.find(r => r.phase === 'limit'), { metric: 'catalog_error', phase: 'limit', code: 'search_rate_limited', count: 1 });
    assert.equal(rows.find(r => r.code === 'exact_source_not_found')!.count, 12);
    assert.deepEqual(rows.find(r => r.phase === 'request'), { metric: 'catalog_error', phase: 'request', code: 'exact_mkv_filename_required', count: 1 });
  });
  let release!: () => void; const gate = new Promise<void>(yes => { release = yes; });
  await withService({ resolve: async () => { await gate; return file; }, discover: async () => [track], extract: unused }, async (service, state, user) => {
    const pending = [1, 2].map(episode => service.subtitles(user.installation, { ...request, id: `tt1234567:1:${episode}` }, user.token));
    await assert.rejects(service.subtitles(user.installation, { ...request, id: 'tt1234567:1:3' }, user.token), /user_queue_full/);
    release(); await Promise.all(pending);
    assert.deepEqual(errors(state), [{ metric: 'catalog_error', phase: 'queue', code: 'user_queue_full', count: 1 }]);
  });
});

test('a shared failing job is counted once, extraction errors carry their phase, and rows expire with telemetry', async () => {
  let now = Date.now();
  const dir = await mkdtemp(join(tmpdir(), 'telemetry-'));
  const state = new HostedState(dir, () => now);
  const service = new HostedService(config(dir), state, { resolve: async () => file, discover: async () => [track], extract: async () => { throw new SafeError('range_upstream_unavailable'); } });
  try {
    const user = state.createInstallation(['por']);
    const listed = await service.subtitles(user.installation, request, user.token);
    const [, catalogKey, captionKey] = new URL(listed.subtitles[0]!.url).pathname.match(/subtitle\/([a-f0-9]{64})\/([a-f0-9]{64})\.srt$/)!;
    const results = await Promise.allSettled([service.caption(user.installation, catalogKey!, captionKey!), service.caption(user.installation, catalogKey!, captionKey!)]);
    assert.ok(results.every(r => r.status === 'rejected'));
    assert.deepEqual(errors(state), [{ metric: 'extract_error', phase: 'extract', code: 'range_upstream_unavailable', count: 1 }]);
    now += 14 * 86400000; await state.sweep();
    assert.deepEqual(errors(state), []);
  } finally { await service.close(); await rm(dir, { recursive: true }); }
});

test('revoking an installation removes its error rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'telemetry-'));
  const state = new HostedState(dir);
  try {
    const user = state.createInstallation(['por']);
    state.record(user.installation.id, 'delivery_error', 9500, { phase: 'deliver', code: 'closed' });
    assert.equal(errors(state).length, 1);
    assert.throws(() => state.record(user.installation.id, 'delivery_error', 1, { phase: 'deliver', code: 'Episode 01.mkv' }), /invalid_metric/);
    assert.ok(state.revoke(user.token));
    assert.deepEqual(errors(state), []);
  } finally { state.close(); await rm(dir, { recursive: true }); }
});
