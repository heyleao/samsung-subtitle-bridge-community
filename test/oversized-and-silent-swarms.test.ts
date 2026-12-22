import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceSearch, addSearch } from '../src/source-search.js';

const adapter = await import(new URL('../../torrent-engine/adapter.ts', import.meta.url).href);
const GiB = 1024 ** 3, name = 'Movie.2020.2160p.REMUX.mkv', hash = (n: number) => n.toString(16).padStart(40, '0');
const listed = (n: number, size: string, filename = name) => ({ infoHash: hash(n), fileIdx: 0, title: `${filename}\n👤 5 💾 ${size} ⚙️ Site`, behaviorHints: { filename } });

/** rqbit and provider stand-in. answer: what adding a torrent does (files, or a failure after some time). */
function setup(streams: unknown[], answer: (h: string) => { files?: { name: string; length: number }[]; failAfterMs?: number }) {
  const added: string[] = [], states = new Map<string, string>();
  const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const fetcher = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.protocol === 'https:') return reply({ streams });
    if (url.pathname === '/torrents' && init.method === 'POST') {
      const h = String(init.body).slice(-40), a = answer(h);
      added.push(h);
      if (a.failAfterMs !== undefined) { await new Promise(yes => setTimeout(yes, a.failAfterMs)); return reply({ error: 'x' }, 500); }
      states.set(h, 'paused'); return reply({ details: { info_hash: h, files: a.files } });
    }
    if (url.pathname === '/torrents') return reply({ torrents: [] });
    const [, , h, action] = url.pathname.split('/');
    if (action === 'stats') return reply({ state: states.get(h!) });
    if (action === 'start') states.set(h!, 'live');
    return reply({});
  }) as unknown as typeof fetch;
  const service = adapter.createTorrentAdapter({ backend: 'http://127.0.0.1:3030', authorization: 'Basic x', fetcher, maxMediaBytes: 8 * GiB, metadataTimeoutMs: 1500 });
  const run = async (extra: object = { filename: name }, hint: object = {}) => {
    const trace = adapter.newTrace(), started = performance.now();
    const result = await service.resolve('movie', 'tt1', extra, hint, trace).then((inventory: object) => Object.keys(inventory)[0], (error: { code: string }) => error.code);
    return { result, trace, ms: performance.now() - started };
  };
  return { service, run, added };
}

test('a source printed far over the size limit is refused at once, without asking the swarm', async () => {
  const s = setup([listed(1, '10.05 GB')], () => ({ files: [{ name, length: Math.round(10.05 * GiB) }] }));
  const found = await s.run();
  assert.equal(found.result, 'media_too_large_le12g');
  assert.deepEqual([s.added, found.trace.oversized], [[], 1]);
  assert.ok(found.ms < 500, String(found.ms));
  await s.service.close();
});

test('only sources clearly over the limit are skipped; one printed near it is still opened and measured', async () => {
  // 8.1 "GB" may be 8.1 decimal gigabytes, about 7.54 GiB: under the limit.
  assert.equal(adapter.clearlyOversized(8.1 * GiB, 8 * GiB), false);
  assert.equal(adapter.clearlyOversized(9 * GiB, 8 * GiB), true);
  assert.equal(adapter.clearlyOversized(undefined, 8 * GiB), false);
  const near = setup([listed(1, '8.1 GB')], () => ({ files: [{ name, length: Math.round(7.6 * GiB) }] }));
  assert.equal((await near.run()).result, hash(1));
  await near.service.close();
  const big = setup([listed(1, '9.5 GB'), listed(2, '4.2 GB', 'Other.mkv')], h => ({ files: [{ name: h === hash(1) ? name : 'Other.mkv', length: Math.round(9.5 * GiB) }] }));
  const found = await big.run();
  assert.equal(found.result, 'media_too_large_le12g'); assert.deepEqual(big.added, []);
  await big.service.close();
});

test('a source chosen earlier is reopened as it is, whatever its printed size', async () => {
  const s = setup([listed(1, '10.05 GB')], () => ({ files: [{ name, length: Math.round(7.9 * GiB) }] }));
  const found = await s.run({ filename: name }, { known: { infoHash: hash(1), fileIdx: 0, filename: name, size: Math.round(7.9 * GiB) } });
  assert.equal(found.result, hash(1));
  assert.equal(found.trace.oversized, undefined);
  await s.service.close();
});

test('a swarm that sends no file list in time is reported as silent, not as an engine failure', async () => {
  const silent = setup([listed(1, '2 GB')], () => ({ failAfterMs: 1500 }));
  const slow = await silent.run();
  assert.equal(slow.result, 'source_swarm_unavailable');
  assert.equal(slow.trace.silent, 1);
  await silent.service.close();
  const broken = setup([listed(1, '2 GB')], () => ({ failAfterMs: 0 }));
  const fast = await broken.run();
  assert.equal(fast.result, 'torrent_backend_unavailable');
  assert.equal(fast.trace.silent, undefined);
  await broken.service.close();
});

test('the new counts reach the log only when set, and silent swarms add up across searches', () => {
  const base = { provider: 'torrentio', listed: 3, named: 1, candidates: 1, tested: 0, mismatch: { name: 0, size: 0, hash: 0 } };
  assert.deepEqual([sourceSearch({ ...base, oversized: 2, silent: 1 })!.oversized, sourceSearch({ ...base, oversized: 2, silent: 1 })!.silent], [2, 1]);
  assert.equal('oversized' in sourceSearch(base)!, false);
  assert.equal('silent' in sourceSearch({ ...base, silent: 'x' })!, false);
  assert.equal(addSearch(sourceSearch({ ...base, silent: 1 }), sourceSearch({ ...base, silent: 1 })!).silent, 2);
});
