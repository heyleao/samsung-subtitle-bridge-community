import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { HostedState } from '../src/hosted/state.js';
import { HostedService, type MediaRequest } from '../src/hosted/service.js';
import { nameLanguage, partialTrack, textLanguage } from '../src/languages.js';
import { SafeError, type Config, type MediaFile, type SubtitleTrack } from '../src/types.js';
import type { DiscoveredTrack } from '../src/extractor.js';

const file = (engine = 'a'): MediaFile => ({ engine: engine.repeat(40), index: 0, filename: 'Episode 01.mkv', size: 500 * 1024 ** 2, selected: true });
const track = (number: number, lang: string, label: string, language = lang): DiscoveredTrack => ({ number, codec: 'S_TEXT/ASS', language, lang, label, fingerprint: String(number).repeat(64).slice(0, 64) });
const request: MediaRequest = { type: 'series', id: 'tt1234567:1:1', extra: { filename: 'Episode 01.mkv' } };
const config = (dir: string): Config => ({ engineUrl: 'http://127.0.0.1:11470', engineMode: 'torrent', publicBaseUrl: 'http://127.0.0.1:7019', bindHost: '127.0.0.1', port: 7019, allowedClients: ['127.0.0.1'], token: 'd'.repeat(64), cacheDirectory: dir, ffmpegPath: '/usr/bin/ffmpeg' });
const english = Array.from({ length: 60 }, (_, i) => `${i + 1}\n00:00:${String(i % 60).padStart(2, '0')},000 --> 00:00:${String(i % 60).padStart(2, '0')},500\nWhat do you want? I don't know, this is the end of it and you are here.\n`).join('\n');
const srt = '1\n00:00:01,000 --> 00:00:03,000\nLegenda\n';
const done = (text = srt) => ({ text, cues: 1, elapsedMs: 1, reads: { bytes: 1, requests: 1 }, resumedEntries: 0, track: { number: 3, language: 'por' } });

type Ops = ConstructorParameters<typeof HostedService>[2];
async function withService(operations: Ops, languages: string[], run: (service: HostedService, state: HostedState, user: ReturnType<HostedState['createInstallation']>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'prepare-'));
  const state = new HostedState(dir), service = new HostedService(config(dir), state, operations);
  service.segmentRetryMs = 1;
  try { await run(service, state, state.createInstallation(languages)); }
  finally { await service.close(); await rm(dir, { recursive: true }); }
}
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
const count = (state: HostedState, metric: string) => (state.telemetry().measurements as unknown as { metric: string; count: number }[]).filter(m => m.metric === metric).reduce((sum, m) => sum + Number(m.count), 0);

test('the installation language track is prepared right after the catalog, without the viewer quota', async () => {
  const extracted: number[] = [];
  const tracks = [track(2, 'eng', 'English'), track(3, 'por', 'Portugues', 'pt'), track(4, 'por', 'Portugues (Brasil)', 'pt-BR')];
  await withService({ resolve: async () => file(), discover: async () => tracks, extract: async (_f, _c, t) => { extracted.push(t!.number); return done(); } }, ['por'], async (service, state, user) => {
    const listed = await service.subtitles(user.installation, request, user.token);
    await settle();
    assert.deepEqual(extracted, [4], 'the Brazilian Portuguese track, once');
    assert.equal(count(state, 'prepare'), 1);
    const [, catalogKey, captionKey] = new URL(listed.subtitles.find(s => s.label.includes('Brasil'))!.url).pathname.match(/subtitle\/([a-f0-9]{64})\/([a-f0-9]{64})\.srt$/)!;
    assert.ok((await service.caption(user.installation, catalogKey!, captionKey!))?.includes('Legenda'));
    assert.deepEqual(extracted, [4], 'the viewer gets the prepared caption from cache');
    // The viewer's own hourly extraction quota was not used by the preparation.
    for (let i = 0; i < 6; i++) state.consume(user.installation.id, 'extractions', 6, 3600000);
  });
});

test('no preparation for "all languages", partial tracks only, or past the service budget', async () => {
  let extractions = 0;
  const ops: Ops = { resolve: async () => file(), discover: async () => [track(3, 'por', 'Portugues')], extract: async () => { extractions++; return done(); } };
  await withService(ops, ['all'], async (service, _state, user) => { await service.subtitles(user.installation, request, user.token); await settle(); });
  assert.equal(extractions, 0);
  await withService({ ...ops, discover: async () => [{ ...track(3, 'por', 'Portugues'), hint: { partial: true } }] }, ['por'], async (service, _state, user) => {
    const listed = await service.subtitles(user.installation, request, user.token); await settle();
    assert.ok(listed.subtitles.some(s => s.label.includes('(parcial)')));
    assert.ok(!listed.subtitles.some(s => s.id.startsWith('ssb-notice-')), 'no notice entry when the language has only partial tracks');
  });
  assert.equal(extractions, 0);
  await withService(ops, ['por'], async (service, state, user) => {
    for (let i = 0; i < 4; i++) state.consume('service:prepare', 'prepare', 4, 3600000);
    await service.subtitles(user.installation, request, user.token); await settle();
  });
  assert.equal(extractions, 0);
});

test('a viewer request for another track stops the preparation and keeps priority', async () => {
  const stops: AbortSignal[] = [];
  const tracks = [track(2, 'eng', 'English'), track(3, 'por', 'Portugues')];
  await withService({
    resolve: async () => file(), discover: async () => tracks,
    extract: async (_f, _c, t, _p, _v, stop) => {
      if (t!.number === 3) { stops.push(stop!); await new Promise((_, no) => stop!.addEventListener('abort', () => no(new SafeError('extraction_cancelled')))); }
      return done();
    },
  }, ['por'], async (service, _state, user) => {
    const listed = await service.subtitles(user.installation, request, user.token); await settle();
    assert.equal(stops.length, 1);
    const englishEntry = listed.subtitles.find(s => s.lang === 'eng')!;
    const [, catalogKey, captionKey] = new URL(englishEntry.url).pathname.match(/subtitle\/([a-f0-9]{64})\/([a-f0-9]{64})\.srt$/)!;
    assert.ok((await service.caption(user.installation, catalogKey!, captionKey!))?.includes('Legenda'));
    assert.ok(stops[0]!.aborted);
  });
});

test('a source whose swarm delivers nothing is replaced by the next equivalent one, and captions stay on it', async () => {
  const resolves: unknown[] = [];
  let discovers = 0;
  await withService({
    resolve: async (_r, hint) => { resolves.push(hint ?? null); return hint?.exclude?.length ? file('b') : hint?.prefer ? file(hint.prefer[0]) : file('a'); },
    discover: async f => { if (discovers++ === 0) { assert.equal(f.engine, 'a'.repeat(40)); throw new SafeError('range_upstream_unavailable'); } return [track(3, 'por', 'Portugues')]; },
    extract: async () => done(), release: async () => {},
  }, ['por'], async (service, state, user) => {
    const listed = await service.subtitles(user.installation, request, user.token); await settle();
    assert.equal(listed.subtitles[0]!.lang, 'por');
    assert.deepEqual(resolves.slice(0, 2), [null, { exclude: ['a'.repeat(40)] }]);
    assert.deepEqual(resolves[2], { prefer: 'b'.repeat(40) }, 'the prepared caption resolves the source the catalog chose');
    assert.equal(count(state, 'source_retry'), 1);
  });
});

test('untagged tracks are labelled from their name, then from their text after extraction', async () => {
  await withService({ resolve: async () => file(), discover: async () => [{ ...track(3, 'und', 'Undetermined', 'und'), hint: { lang: 'eng' } }], extract: async () => done() }, ['por'], async (service, _state, user) => {
    const { subtitles } = await service.subtitles(user.installation, request, user.token);
    assert.equal(subtitles[0]!.lang, 'eng');
    assert.match(subtitles[0]!.label, /English \(detectado\)/);
    assert.ok(!subtitles.some(s => s.id.startsWith('ssb-notice-')), 'no notice entry for a missing language');
  });
  await withService({ resolve: async () => file(), discover: async () => [track(3, 'und', 'Undetermined', 'und')], extract: async () => done(english) }, ['eng'], async (service, _state, user) => {
    const first = await service.subtitles(user.installation, request, user.token);
    assert.equal(first.subtitles[0]!.lang, 'und');
    const [, catalogKey, captionKey] = new URL(first.subtitles[0]!.url).pathname.match(/subtitle\/([a-f0-9]{64})\/([a-f0-9]{64})\.srt$/)!;
    await service.caption(user.installation, catalogKey!, captionKey!);
    const second = await service.subtitles(user.installation, request, user.token);
    assert.equal(second.subtitles[0]!.lang, 'eng');
    assert.equal(second.subtitles[0]!.url, first.subtitles[0]!.url, 'relabelling never changes the cached caption');
  });
});

test('language helpers stay conservative', () => {
  assert.equal(nameLanguage('English SDH'), 'eng');
  assert.equal(nameLanguage('Português (Brasil)'), 'por');
  assert.equal(nameLanguage('English / Español'), undefined);
  assert.equal(nameLanguage(undefined), undefined);
  assert.ok(partialTrack('Forced')); assert.ok(partialTrack('Signs & Songs')); assert.ok(!partialTrack('Full'));
  assert.equal(textLanguage(english), 'eng');
  assert.equal(textLanguage('1\n00:00:01,000 --> 00:00:02,000\nhi\n'), undefined, 'too little text');
  const portuguese = Array.from({ length: 50 }, () => 'Você não está aqui para isso, mas eu estou muito feliz com uma coisa então também.').join('\n');
  assert.equal(textLanguage(portuguese), 'por');
});

test('the main language always leads the list: Brazilian first, complete before partial, then other chosen languages', async () => {
  const tracks: DiscoveredTrack[] = [track(2, 'eng', 'English'), track(3, 'por', 'Portugues', 'pt'), { ...track(5, 'por', 'Portugues (Brasil)', 'pt-BR'), hint: { partial: true } },
    track(6, 'spa', 'Spanish'), track(4, 'por', 'Portugues (Brasil)', 'pt-BR')];
  await withService({ resolve: async () => file(), discover: async () => tracks, extract: async () => done() }, ['por', 'spa'], async (service, _state, user) => {
    const { subtitles } = await service.subtitles(user.installation, request, user.token);
    assert.deepEqual(subtitles.map(s => s.label.replace('Hospedado: ', '').replace(' - Completa', '')), [
      'Portugues (Brasil)', 'Portugues', 'Portugues (Brasil) (parcial)', 'Spanish', 'English']);
    assert.deepEqual(subtitles.map(s => s.url.match(/([a-f0-9]{64})\.srt$/)![1]).length, 5);
  });
});

test('a file without any embedded subtitle lists nothing, and one without the viewer language lists only real tracks', async () => {
  await withService({ resolve: async () => file(), discover: async () => [], extract: async () => done() }, ['por'], async (service, _state, user) => {
    const listed = await service.subtitles(user.installation, request, user.token); await settle();
    assert.deepEqual(listed.subtitles, []);
  });
  await withService({ resolve: async () => file(), discover: async () => [track(2, 'eng', 'English')], extract: async () => done() }, ['por'], async (service, _state, user) => {
    const listed = await service.subtitles(user.installation, request, user.token); await settle();
    assert.deepEqual(listed.subtitles.map(s => s.lang), ['eng']);
  });
});
