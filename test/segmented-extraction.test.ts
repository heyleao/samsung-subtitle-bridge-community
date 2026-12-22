import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostedState } from '../src/hosted/state.js';
import { HostedService, type MediaRequest } from '../src/hosted/service.js';
import { FairQueue } from '../src/hosted/queue.js';
import { createRangeFetch } from '../src/engine.js';
import { SafeError, type Config, type MediaFile, type SubtitleTrack } from '../src/types.js';

const GiB = 1024 ** 3, MiB = 1024 ** 2;
const file: MediaFile = { engine: 'a'.repeat(40), index: 0, filename: 'Episode 01.mkv', size: 5 * GiB, selected: true };
const track: SubtitleTrack = { number: 3, codec: 'S_TEXT/ASS', language: 'pt-BR', lang: 'por', label: 'Portugues', fingerprint: 'f'.repeat(64) };
const request: MediaRequest = { type: 'series', id: 'tt1234567:1:1', extra: { filename: 'Episode 01.mkv' } };
const config = (dir: string): Config => ({ engineUrl: 'http://127.0.0.1:11470', engineMode: 'torrent', publicBaseUrl: 'http://127.0.0.1:7019', bindHost: '127.0.0.1', port: 7019, allowedClients: ['127.0.0.1'], token: 'd'.repeat(64), cacheDirectory: dir, ffmpegPath: '/usr/bin/ffmpeg' });
const srt = '1\n00:00:01,000 --> 00:00:03,000\nLegenda\n';
const done = { text: srt, cues: 900, elapsedMs: 1, reads: { bytes: 4 * MiB, requests: 900 }, resumedEntries: 0, track: { number: 3, language: 'por' } };
type Step = (progress: (completed: number, total: number) => void) => Promise<typeof done>;

async function run(steps: Step[], release?: () => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'segments-'));
  const state = new HostedState(dir);
  const calls = { resolve: 0, extract: 0 };
  let downloaded = 0;
  const service = new HostedService(config(dir), state, {
    resolve: async () => { calls.resolve++; return file; }, discover: async () => [track],
    // Each segment downloads 1.5 GiB; release() resets the torrent counter like the adapter does.
    extract: async (_file, _config, _track, progress) => { const step = steps[calls.extract++]!; downloaded += 1536 * MiB; return step(progress!); },
    downloadedBytes: async () => downloaded,
    ...(release ? { release: async () => { await release(); downloaded = 0; } } : {}),
  });
  service.segmentRetryMs = 1;
  try {
    const user = state.createInstallation(['por']);
    const listed = await service.subtitles(user.installation, request, user.token);
    const [, catalogKey, captionKey] = new URL(listed.subtitles[0]!.url).pathname.match(/subtitle\/([a-f0-9]{64})\/([a-f0-9]{64})\.srt$/)!;
    const outcome = await service.caption(user.installation, catalogKey!, captionKey!).then(text => ({ text }), (error: unknown) => ({ error }));
    const extractions = state.telemetry().extractions as unknown as { downloadedMiB: number; segments: number }[];
    const errors = (state.telemetry().errors as unknown as { code: string }[]).map(e => e.code);
    return { outcome, calls, extractions, errors };
  } finally { await service.close(); await rm(dir, { recursive: true }); }
}
const segmentFull = (from: number, to: number): Step => async progress => { for (let i = from; i <= to; i++) progress(i, 900); throw new SafeError('segment_budget'); };

test('a file larger than the piece cache finishes in segments resumed from the checkpoint', async () => {
  let releases = 0, busy = 2;
  const result = await run([segmentFull(0, 300), segmentFull(300, 600), async progress => { progress(900, 900); return done; }],
    async () => { releases++; if (busy-- > 0) throw new SafeError('torrent_release_failed'); });
  assert.ok('text' in result.outcome && result.outcome.text?.includes('Legenda'));
  assert.equal(result.calls.extract, 3);
  assert.equal(result.calls.resolve, 4, 'catalog plus one resolve per segment');
  assert.equal(releases, 2 + 2 + 1, 'busy retires are retried, then one retire per segment and one at the end');
  assert.deepEqual(result.extractions.map(({ downloadedMiB, segments }) => ({ downloadedMiB, segments })), [{ downloadedMiB: 3 * 1536, segments: 3 }]);
});

test('a segment that validates no new block fails instead of looping', async () => {
  const result = await run([segmentFull(0, 300), segmentFull(300, 300)], async () => {});
  assert.ok('error' in result.outcome && result.outcome.error instanceof SafeError && result.outcome.error.code === 'segment_no_progress');
  assert.deepEqual(result.errors, ['segment_no_progress']);
});

test('segmenting is bounded and needs a way to drop the cached pieces', async () => {
  const many = Array.from({ length: 16 }, (_, i) => segmentFull(i * 10, i * 10 + 10));
  const bounded = await run(many, async () => {});
  assert.ok('error' in bounded.outcome && (bounded.outcome.error as SafeError).code === 'segment_limit');
  assert.equal(bounded.calls.extract, 12);
  const noRelease = await run([segmentFull(0, 300)]);
  assert.ok('error' in noRelease.outcome && (noRelease.outcome.error as SafeError).code === 'segment_limit');
});

test('queued catalogs run before queued extractions, without preempting the active job', async () => {
  const queue = new FairQueue();
  const order: string[] = [];
  let finish!: () => void;
  const active = queue.submit('a', 'caption:1', () => new Promise<void>(yes => { order.push('caption:1'); finish = yes; }));
  await new Promise(yes => setImmediate(yes));
  const later = [queue.submit('b', 'caption:2', async () => { order.push('caption:2'); }), queue.submit('c', 'catalog:3', async () => { order.push('catalog:3'); })];
  finish();
  await Promise.all([active, ...later]);
  assert.deepEqual(order, ['caption:1', 'catalog:3', 'caption:2']);
});

test('the engine segment signal is surfaced as segment_budget and not retried', async () => {
  let requests = 0;
  const range = createRangeFetch('http://127.0.0.1:11470/x', AbortSignal.timeout(5000), async () => { requests++; return new Response('{}', { status: 507 }); }, 100, { attempts: 3 });
  await assert.rejects(range.fetch('http://127.0.0.1:11470/x', { headers: { Range: 'bytes=0-9' } }), (error: unknown) => error instanceof SafeError && error.code === 'segment_budget');
  assert.equal(requests, 1);
});

test('a timed-out caption group is retried later with fewer readers, but not forever', async () => {
  const { slowSwarmPolicy, MAX_GROUP_REQUEUES } = await import('../src/extractor.js');
  const jobs = [[0], [1, 2]], controller = new AbortController();
  const policy = slowSwarmPolicy(12, jobs, controller.signal);
  const slow = new SafeError('range_upstream_unavailable');
  assert.equal(policy.requeue(jobs[1]!, slow), true);
  assert.deepEqual(jobs.at(-1), [1, 2]);
  assert.deepEqual([policy.allowed, policy.requeued], [6, 1]);
  for (let i = 1; i < MAX_GROUP_REQUEUES; i++) assert.equal(policy.requeue(jobs[1]!, slow), true);
  assert.equal(policy.allowed, 2, 'never below two readers');
  assert.equal(policy.requeue(jobs[1]!, slow), false, 'a group that keeps failing aborts the extraction');
  assert.equal(policy.requeue(jobs[0]!, new SafeError('subtitle_block_missing')), false, 'corrupt data is never retried');
  controller.abort();
  assert.equal(policy.requeue(jobs[0]!, slow), false, 'the extraction deadline still wins');
});
