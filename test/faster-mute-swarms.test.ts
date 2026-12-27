import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { discoverTracks } from '../src/extractor.js';
import { DISCOVERY_READ, validateConfig, withDiscoveryEnv } from '../src/config.js';
import { SafeError, type Config, type MediaFile } from '../src/types.js';

const adapter = await import(new URL('../../torrent-engine/adapter.ts', import.meta.url).href);
const GiB = 1024 ** 3, name = 'Movie.2020.1080p.WEB-DL.mkv', hash = (n: number) => n.toString(16).padStart(40, '0');
const SLOW = !process.env.SSB_SLOW_TESTS;

/**
 * rqbit stand-in. Like rqbit, adding a torrent waits for the swarm's file list up to the
 * timeout_ms it was given and answers an error once that runs out.
 * listAfter: when each swarm sends its file list (Infinity: never).
 */
/** refuseAfter: rqbit gives up on the second magnet ask (the first background one) after this long, as seen on the beta. */
function swarm(listAfter: Record<string, number>, metadataTimeoutMs: number, options: { lateMetadataMs?: number; refuseAfter?: number } = {}) {
  const states = new Map<string, string>(), events: string[] = [], adds: string[] = [], lines: Record<string, unknown>[] = [];
  const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const torrentFile = (h: string) => Buffer.from(`d4:info${h}e`);
  const fetcher = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.protocol === 'https:') {
      const id = url.pathname.split('/').pop()!.replace('.json', '');
      return reply({ streams: [{ infoHash: hash(Number(id.slice(2))), fileIdx: 0, title: `${name}\n👤 5 💾 2 GB`, behaviorHints: { filename: name } }] });
    }
    if (url.pathname === '/torrents' && init.method === 'POST') {
      if (url.searchParams.get('is_url') !== 'true') {
        // A .torrent file: no swarm needed for the file list.
        const h = Buffer.from(init.body as Uint8Array).toString().match(/^d4:info([0-9a-f]{40})e$/)![1]!;
        adds.push('torrent'); states.set(h, 'paused');
        return reply({ details: { info_hash: h, files: [{ name, length: 2 * GiB }] } });
      }
      const h = String(init.body).slice(-40), after = listAfter[h] ?? Infinity;
      adds.push('magnet');
      const refused = options.refuseAfter !== undefined && adds.filter(a => a === 'magnet').length === 2;
      const wait = refused ? Math.min(options.refuseAfter!, Number(url.searchParams.get('timeout_ms'))) : Number(url.searchParams.get('timeout_ms'));
      await new Promise((yes, no) => {
        const timer = setTimeout(yes, Math.min(after, wait));
        init.signal?.addEventListener('abort', () => { clearTimeout(timer); no(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
      });
      if (after > wait) return reply({ error: 'timeout' }, 500);
      states.set(h, 'paused');
      return reply({ details: { info_hash: h, files: [{ name, length: 2 * GiB }] } });
    }
    if (url.pathname === '/torrents') return reply({ torrents: [...states.keys()].map(info_hash => ({ info_hash })) });
    const [, , h, action] = url.pathname.split('/');
    if (action === 'metadata') return states.has(h!) ? new Response(torrentFile(h!)) : reply({}, 404);
    if (action === 'delete') { const had = states.delete(h!); return had ? reply({}) : reply({ error: 'not found' }, 404); }
    if (action === 'stats') return reply({ state: states.get(h!) });
    if (action === 'start') states.set(h!, 'live');
    return reply({});
  }) as unknown as typeof fetch;
  const service = adapter.createTorrentAdapter({ backend: 'http://127.0.0.1:3030', authorization: 'Basic x', fetcher, maxMediaBytes: 8 * GiB, metadataTimeoutMs,
    lateMetadataMs: options.lateMetadataMs ?? 0, log: (line: string) => { const item = JSON.parse(line); lines.push(item); events.push(item.outcome); } });
  const run = async (n: number) => {
    const started = performance.now(), trace = adapter.newTrace();
    const result = await service.resolve('movie', `tt${n}`, { filename: name }, {}, trace)
      .then((inventory: object) => Object.keys(inventory)[0] === hash(n) ? 'ok' : 'other', (error: { code: string }) => error.code);
    return { result, ms: performance.now() - started, trace };
  };
  const until = async (outcome: string) => { for (let i = 0; i < 400 && !events.includes(outcome); i++) await new Promise(yes => setTimeout(yes, 25)); return events.includes(outcome); };
  return { service, run, events, adds, lines, until, torrents: () => states.size };
}

test('the defaults wait 60 s for the file list and 3 x 20 s for the header, as before PR 10', () => {
  // A 20 s wait lost a release that answered in time with 60 s (One Piece 21x95 took 76 s in all on the beta).
  assert.equal(adapter.METADATA_TIMEOUT_MS, 60000);
  assert.equal(adapter.LATE_METADATA_MS, 120000, 'then up to 2 min more in the background, only while idle');
  assert.deepEqual(DISCOVERY_READ, { attempts: 3, timeoutMs: 20000 });
});

test('swarms that send the file list before the wait ends are used; later or never fails within the wait', async () => {
  // One tenth of the real scale: 2 s stands for the 20 s default, the swarms answer at 0.5, 1.5, 1.9, 2.1 s and never.
  const s = swarm({ [hash(1)]: 500, [hash(2)]: 1500, [hash(3)]: 1900, [hash(4)]: 2100 }, 2000);
  for (const n of [1, 2, 3]) assert.equal((await s.run(n)).result, 'ok', `swarm ${n}`);
  for (const n of [4, 5]) {
    const { result, ms } = await s.run(n);
    assert.equal(result, 'source_swarm_unavailable', `swarm ${n}`);
    assert.ok(ms >= 1900 && ms < 2500, `swarm ${n} took ${ms}`);
  }
  await s.service.close();
});

test('a mute swarm holds the engine only for the wait, then the next title resolves', async () => {
  const s = swarm({ [hash(2)]: 100 }, 2000);
  const mute = s.run(1);
  await new Promise(yes => setTimeout(yes, 50));
  assert.equal((await s.run(2)).result, 'resolution_busy');
  const first = await mute;
  assert.equal(first.result, 'source_swarm_unavailable');
  assert.ok(first.ms < 2500, String(first.ms));
  assert.equal((await s.run(2)).result, 'ok');
  await s.service.close();
});

// --- Listing reads: an MKV whose header is behind a swarm that stalls.
const hex = (id: string) => Buffer.from(id, 'hex');
const size = (n: number) => { const b = Buffer.alloc(8); b[0] = 0x01; b.writeUIntBE(n, 2, 6); return b; };
const el = (id: string, ...children: Buffer[]) => { const body = Buffer.concat(children); return Buffer.concat([hex(id), size(body.length), body]); };
const uint = (id: string, n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return el(id, b); };
const text = (id: string, value: string) => el(id, Buffer.from(value));
function mkv() {
  const header = el('1a45dfa3', text('4282', 'matroska'), uint('4287', 4), uint('4285', 2));
  const segment = Buffer.concat([hex('18538067'), Buffer.from('01ffffffffffffff', 'hex')]);
  const info = el('1549a966', uint('2ad7b1', 1000000));
  const tracks = el('1654ae6b', el('ae', uint('d7', 1), uint('73c5', 1), uint('83', 0x11), text('86', 'S_HDMV/PGS'), text('22b59c', 'por')));
  const seekHead = el('114d9b74', el('4dbb', el('53ab', hex('1654ae6b')), uint('53ac', 0)));
  const fixed = el('114d9b74', el('4dbb', el('53ab', hex('1654ae6b')), uint('53ac', seekHead.length + info.length)));
  const file = Buffer.alloc(4 * 1024 ** 2);
  Buffer.concat([header, segment, fixed, info, tracks]).copy(file);
  return file;
}
/** Leaves the first `stalled` requests unanswered, like a swarm that has not delivered the piece yet. */
async function stalling(data: Buffer, stalled: number) {
  let seen = 0;
  const open = new Set<ServerResponse>();
  const server = createServer((request, response) => {
    if (seen++ < stalled) { open.add(response); return; }
    const range = request.headers.range!.match(/^bytes=(\d+)-(\d+)$/)!;
    const start = Number(range[1]), end = Math.min(Number(range[2]), data.length - 1);
    response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 }).end(data.subarray(start, end + 1));
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const file: MediaFile = { engine: 'a'.repeat(40), index: 0, filename: 'Movie.mkv', size: data.length, selected: true };
  const config = (discoveryRead?: Config['discoveryRead']) => ({ engineUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, engineMode: 'torrent', ...(discoveryRead ? { discoveryRead } : {}) }) as Config;
  return { file, config, close: () => { for (const r of open) r.destroy(); server.closeAllConnections(); return new Promise<void>(yes => server.close(() => yes())); } };
}

test('a header read that times out once is retried and the listing succeeds', async () => {
  const source = await stalling(mkv(), 1);
  try {
    const found = await discoverTracks(source.file, source.config({ attempts: 2, timeoutMs: 400 }));
    assert.equal(found.empty, 'image_only');
  } finally { await source.close(); }
});

test('a header that never arrives fails within attempts x timeout as a dead swarm', async () => {
  const source = await stalling(mkv(), Infinity);
  try {
    const started = performance.now();
    await assert.rejects(discoverTracks(source.file, source.config({ attempts: 2, timeoutMs: 400 })), (error: unknown) => error instanceof SafeError && error.code === 'range_upstream_unavailable');
    const ms = performance.now() - started;
    assert.ok(ms >= 800 && ms < 1600, String(ms));
  } finally { await source.close(); }
});

test('operators can change the listing reads, within bounds', () => {
  const base = { engineUrl: 'http://127.0.0.1:11470', engineMode: 'torrent', publicBaseUrl: 'https://a.example', bindHost: '127.0.0.1', port: 7019, allowedClients: ['127.0.0.1'], token: 'd'.repeat(64), cacheDirectory: '/data', ffmpegPath: '/usr/bin/ffmpeg' } as Config;
  assert.equal(withDiscoveryEnv(base, {}).discoveryRead, undefined);
  assert.deepEqual(validateConfig(withDiscoveryEnv(base, { SSB_DISCOVERY_READ_TIMEOUT_S: '15' })).discoveryRead, { attempts: 3, timeoutMs: 15000 });
  assert.deepEqual(validateConfig(withDiscoveryEnv(base, { SSB_DISCOVERY_READ_ATTEMPTS: '2' })).discoveryRead, { attempts: 2, timeoutMs: 20000 });
  for (const env of [{ SSB_DISCOVERY_READ_ATTEMPTS: '4' }, { SSB_DISCOVERY_READ_TIMEOUT_S: '30' }, { SSB_DISCOVERY_READ_TIMEOUT_S: 'x' }]) {
    assert.throws(() => validateConfig(withDiscoveryEnv(base, env)), (error: unknown) => error instanceof SafeError && error.code === 'invalid_discovery_read');
  }
});

// Real scale, opt-in (SSB_SLOW_TESTS=1): about four minutes.
test('real scale: swarms at 5, 45 and 59 s succeed; at 61 s or never they fail by about 60 s', { skip: SLOW }, async () => {
  const s = swarm({ [hash(1)]: 5000, [hash(2)]: 45000, [hash(3)]: 59000, [hash(4)]: 61000 }, adapter.METADATA_TIMEOUT_MS);
  for (const n of [1, 2, 3]) assert.equal((await s.run(n)).result, 'ok', `swarm ${n}`);
  for (const n of [4, 5]) {
    const { result, ms } = await s.run(n);
    assert.equal(result, 'source_swarm_unavailable');
    assert.ok(ms < 61000, `swarm ${n} took ${ms}`);
    console.log(`  swarm ${n}: ${(ms / 1000).toFixed(1)} s`);
  }
  await s.service.close();
});

test('real scale: a header that never arrives fails by about 61 s', { skip: SLOW }, async () => {
  const source = await stalling(mkv(), Infinity);
  try {
    const started = performance.now();
    await assert.rejects(discoverTracks(source.file, source.config()), (error: unknown) => error instanceof SafeError && error.code === 'range_upstream_unavailable');
    const ms = performance.now() - started;
    console.log(`  header: ${(ms / 1000).toFixed(1)} s`);
    assert.ok(ms >= 60000 && ms <= 62000, String(ms));
  } finally { await source.close(); }
});

// --- A swarm that misses the wait may still answer: asked again in the background, only while idle.
test('a swarm answering after the wait: the first request fails on time, the next one opens at once', async () => {
  // One tenth of the real scale: wait 2 s, background 4 s more, the swarm answers 3 s after each ask (30 s real).
  const s = swarm({ [hash(1)]: 3000 }, 2000, { lateMetadataMs: 4000 });
  const first = await s.run(1);
  assert.equal(first.result, 'source_swarm_unavailable');
  assert.ok(first.ms < 2500, String(first.ms));
  assert.ok(await s.until('cached'), 'background finished');
  assert.equal(s.torrents(), 0, 'only the .torrent is kept, the engine holds no torrent');
  const second = await s.run(1);
  assert.equal(second.result, 'ok');
  assert.ok(second.ms < 300, String(second.ms));
  assert.equal(second.trace.prefetched, 1);
  assert.deepEqual(s.adds, ['magnet', 'magnet', 'torrent']);
  await s.service.close();
});

test('any new request cancels the background ask at once and is served without extra delay', async () => {
  const s = swarm({ [hash(2)]: 100 }, 2000, { lateMetadataMs: 4000 });
  assert.equal((await s.run(1)).result, 'source_swarm_unavailable');
  await new Promise(yes => setTimeout(yes, 100));
  const other = await s.run(2);
  assert.equal(other.result, 'ok');
  assert.ok(other.ms < 400, String(other.ms));
  assert.deepEqual(s.events, ['cancelled']);
  assert.equal(s.torrents(), 1, 'only the requested torrent');
  await s.service.close();
});

test('a background ask that also gets nothing is not repeated for that source for a while', async () => {
  const s = swarm({}, 500, { lateMetadataMs: 500 });
  assert.equal((await s.run(1)).result, 'source_swarm_unavailable');
  assert.ok(await s.until('timed_out'));
  assert.equal((await s.run(1)).result, 'source_swarm_unavailable');
  await new Promise(yes => setTimeout(yes, 800));
  assert.deepEqual([s.events, s.adds.length], [['timed_out'], 3]);
  await s.service.close();
});

test('when rqbit gives up early, the background ask asks again and still gets the file list', async () => {
  // As at 23:09 on the beta: the background ask ended after 23 s of a 40 s budget. Here rqbit gives up after 0.3 s.
  const s = swarm({ [hash(1)]: 500 }, 400, { lateMetadataMs: 5000, refuseAfter: 300 });
  assert.equal((await s.run(1)).result, 'source_swarm_unavailable');
  assert.ok(await s.until('cached'));
  const [line] = s.lines;
  assert.equal(line!.outcome, 'cached');
  assert.ok((line!.asks as number) >= 2, JSON.stringify(line));
  assert.equal(line!.status, 500, 'the refusal is logged as a number only');
  assert.equal(s.torrents(), 0);
  assert.equal((await s.run(1)).result, 'ok');
  await s.service.close();
});

test('a background ask runs its whole budget unless a request cancels it', async () => {
  const s = swarm({}, 400, { lateMetadataMs: 3000, refuseAfter: 300 });
  const started = performance.now();
  assert.equal((await s.run(1)).result, 'source_swarm_unavailable');
  assert.ok(await s.until('timed_out'));
  const spent = performance.now() - started - 400;
  assert.ok(spent >= 2000 && spent < 3800, `background ask lasted ${spent} ms`);
  assert.ok((s.lines[0]!.asks as number) >= 2, JSON.stringify(s.lines[0]));
  assert.deepEqual(Object.keys(s.lines[0]!).sort(), ['asks', 'event', 'outcome', 's', 'status', 't'], 'no hash, name or address in the log');
  assert.equal(s.torrents(), 0, 'the engine holds no torrent afterwards');
  await s.service.close();
});

test('the background ask can be turned off', async () => {
  const s = swarm({ [hash(1)]: 700 }, 500, { lateMetadataMs: 0 });
  assert.equal((await s.run(1)).result, 'source_swarm_unavailable');
  await new Promise(yes => setTimeout(yes, 300));
  assert.deepEqual([s.events, s.adds.length], [[], 1]);
  await s.service.close();
});

test('the .torrent cache is bounded in entries, bytes and age', () => {
  let clock = 0;
  const cache = adapter.torrentCache({ entries: 3, bytes: 100, ttlMs: 1000 }, () => clock);
  for (const n of [1, 2, 3, 4]) cache.set(hash(n), Buffer.alloc(10));
  assert.equal(cache.size, 3);
  assert.equal(cache.get(hash(1)), undefined, 'oldest dropped first');
  cache.set(hash(5), Buffer.alloc(90));
  assert.deepEqual([cache.size, cache.get(hash(3)), cache.get(hash(4))?.length, cache.get(hash(5))?.length], [2, undefined, 10, 90], 'byte budget: oldest dropped until it fits');
  cache.set(hash(6), Buffer.alloc(101));
  assert.equal(cache.get(hash(6)), undefined, 'a file over the byte budget is not kept');
  clock = 1001;
  assert.equal(cache.get(hash(5)), undefined, 'expired');
});
