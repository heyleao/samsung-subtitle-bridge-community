import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostedState } from '../src/hosted/state.js';
import { HostedService, type MediaRequest } from '../src/hosted/service.js';
import type { Config, MediaFile, SubtitleTrack } from '../src/types.js';

const GiB = 1024 ** 3, MiB = 1024 ** 2;
const file: MediaFile = { engine: 'a'.repeat(40), index: 0, filename: 'Episode 01.mkv', size: Math.round(1.2 * GiB), selected: true };
const track: SubtitleTrack = { number: 3, codec: 'S_TEXT/ASS', language: 'pt-BR', lang: 'por', label: 'Portugues', fingerprint: 'f'.repeat(64) };
const request: MediaRequest = { type: 'series', id: 'tt1234567:1:1', extra: { filename: 'Episode 01.mkv' } };
const config = (dir: string): Config => ({ engineUrl: 'http://127.0.0.1:11470', engineMode: 'torrent', publicBaseUrl: 'http://127.0.0.1:7019', bindHost: '127.0.0.1', port: 7019, allowedClients: ['127.0.0.1'], token: 'd'.repeat(64), cacheDirectory: dir, ffmpegPath: '/usr/bin/ffmpeg' });
const srt = '1\n00:00:01,000 --> 00:00:03,000\nLegenda\n';
type Sample = { sizeClassMiB: number; downloadedMiB: number | null; rangeKiB: number; requests: number; cues: number; source: string };
const samples = (state: HostedState) => (state.telemetry().extractions as unknown as Sample[]).map(({ sizeClassMiB, downloadedMiB, rangeKiB, requests, cues, source }) => ({ sizeClassMiB, downloadedMiB, rangeKiB, requests, cues, source }));

async function extractOnce(downloaded: (() => Promise<number | null>) | undefined) {
  const dir = await mkdtemp(join(tmpdir(), 'samples-'));
  const state = new HostedState(dir);
  const service = new HostedService(config(dir), state, {
    resolve: async () => file, discover: async () => [track],
    extract: async () => ({ text: srt, cues: 241, elapsedMs: 1, reads: { bytes: 1586182, requests: 410 }, resumedEntries: 0, track: { number: 3, language: 'por' } }),
    ...(downloaded ? { downloadedBytes: downloaded } : {}),
  });
  try {
    const user = state.createInstallation(['por']);
    const listed = await service.subtitles(user.installation, request, user.token);
    const [, catalogKey, captionKey] = new URL(listed.subtitles[0]!.url).pathname.match(/subtitle\/([a-f0-9]{64})\/([a-f0-9]{64})\.srt$/)!;
    assert.ok((await service.caption(user.installation, catalogKey!, captionKey!))?.includes('Legenda'));
    return samples(state);
  } finally { await service.close(); await rm(dir, { recursive: true }); }
}

test('a completed extraction records downloaded bytes and reads without identifying the media', async () => {
  let counter = 100 * MiB;
  const rows = await extractOnce(async () => { const value = counter; counter += 350 * MiB; return value; });
  assert.deepEqual(rows, [{ sizeClassMiB: 1280, downloadedMiB: 350, rangeKiB: 1549, requests: 410, cues: 241, source: 'mkv' }]);
});

test('an unavailable or reset download counter is stored as unknown, not as a wrong number', async () => {
  assert.equal((await extractOnce(async () => null))[0]!.downloadedMiB, null);
  let calls = 0;
  assert.equal((await extractOnce(async () => (++calls === 1 ? 500 * MiB : 10 * MiB)))[0]!.downloadedMiB, null);
  assert.equal((await extractOnce(undefined))[0]!.downloadedMiB, null);
});

test('samples are bounded and expire with telemetry retention', async () => {
  let now = Date.now();
  const dir = await mkdtemp(join(tmpdir(), 'samples-'));
  const state = new HostedState(dir, () => now);
  try {
    for (let i = 0; i < 510; i++) state.recordExtraction({ fileBytes: GiB, downloadedBytes: MiB, rangeBytes: 1024, requests: 1, cues: 1, elapsedMs: 1, source: 'mkv' });
    assert.equal(samples(state).length, 50);
    assert.throws(() => state.recordExtraction({ fileBytes: 1, downloadedBytes: 1, rangeBytes: 1, requests: 1, cues: 1, elapsedMs: 1, source: 'x' as 'mkv' }), /invalid_metric/);
    now += 14 * 86400000; await state.sweep();
    assert.equal(state.telemetry(14).extractions.length, 0);
  } finally { state.close(); await rm(dir, { recursive: true }); }
});
