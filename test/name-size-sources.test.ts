import test from 'node:test';
import assert from 'node:assert/strict';

// The engine adapter is TypeScript run directly by Node (type stripping); it needs dist/ built.
const adapter = await import(new URL('../../torrent-engine/adapter.ts', import.meta.url).href);
const name = '[SubsPlease] One Piece - 986 (1080p) [DA9041CA].mkv';
const hash = (c: string) => c.repeat(40);
const stream = (infoHash: string, fileIdx: number, size: string, filename = name) => ({ infoHash, fileIdx, title: `Pack\n${filename}\n👤 24 💾 ${size} ⚙️ Site`, behaviorHints: { filename } });
const provider = (streams: unknown[]) => (async () => new Response(JSON.stringify({ streams }))) as unknown as typeof fetch;
const sources = (streams: unknown[], extra: Record<string, string> = { filename: name }) => adapter.torrentioSources('series', 'tt0388629:21:95', extra, provider(streams));

test('printed sizes are parsed in either unit base and compared with rounding tolerance', () => {
  assert.equal(adapter.displayedSize('x\n👤 24 💾 1.36 GB ⚙️ NyaaSi').text, '1.36 GB');
  assert.equal(adapter.displayedSize('no size here'), undefined);
  const hint = adapter.displayedSize('💾 1.36 GB').bytes;
  assert.ok(adapter.matchesSizeHint(1_460_000_000, hint), '1.36 GiB file');
  assert.ok(adapter.matchesSizeHint(1_360_000_000, hint), '1.36 GB printed in 1000 units');
  assert.ok(!adapter.matchesSizeHint(760_000_000, hint), 'a 720p encode is not the 1080p one');
});

test('without the client hash, sources sharing a name are accepted only when every printed size is equal', async () => {
  const same = await sources([stream(hash('a'), 0, '1.36 GB'), stream(hash('b'), 94, '1.36 GB')]);
  assert.equal(same.length, 2);
  assert.ok(same.every((s: { sizeHint?: number }) => s.sizeHint! > 1e9));
  // Same filename, different encodes (seen for real: 519.17 MB vs 590.11 MB, 1.37 GB vs 707.91 MB).
  await assert.rejects(sources([stream(hash('a'), 0, '519.17 MB'), stream(hash('b'), 1, '590.11 MB')]), /ambiguous_source/);
  await assert.rejects(sources([stream(hash('a'), 0, '1.36 GB'), { ...stream(hash('b'), 1, ''), title: name }]), /ambiguous_source/);
  await assert.rejects(sources(Array.from({ length: 5 }, (_, i) => stream(hash('abcde'[i]!), i, '1.36 GB'))), /ambiguous_source/);
  assert.equal((await sources([stream(hash('a'), 0, '1.36 GB')])).length, 1, 'a single source is unchanged');
});

/** Minimal rqbit HTTP API: add (paused), state, selection, start and delete. */
function backend(lengths: Record<string, number>) {
  const states = new Map<string, string>(), added: string[] = [];
  const reply = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  const fetcher = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input)), path = url.pathname;
    if (path === '/torrents' && init.method === 'POST') {
      const infoHash = String(init.body).slice(-40); added.push(infoHash); states.set(infoHash, 'paused');
      return reply({ details: { info_hash: infoHash, files: [{ name, length: lengths[infoHash] }] } });
    }
    if (path === '/torrents') return reply({ torrents: [] });
    const [, , infoHash, action] = path.split('/');
    if (action === 'stats') return reply({ state: states.get(infoHash!) });
    if (action === 'start') states.set(infoHash!, 'live');
    if (action === 'delete') states.delete(infoHash!);
    return reply({});
  }) as unknown as typeof fetch;
  return { fetcher, added };
}

test('the real file length must match the printed size, otherwise the next source is tried', async () => {
  const hint = adapter.displayedSize('💾 1.36 GB').bytes;
  const engine = backend({ [hash('a')]: 760_000_000, [hash('b')]: Math.round(hint) });
  const service = adapter.createTorrentAdapter({ backend: 'http://127.0.0.1:3030', authorization: 'Basic x', fetcher: engine.fetcher, maxMediaBytes: 8 * 1024 ** 3,
    provider: async () => [{ infoHash: hash('a'), fileIdx: 0, sizeHint: hint }, { infoHash: hash('b'), fileIdx: 0, sizeHint: hint }] });
  const inventory = await service.resolve('series', 'tt0388629:21:95', { filename: name });
  assert.deepEqual(engine.added, [hash('a'), hash('b')]);
  assert.deepEqual(Object.keys(inventory), [hash('b')]);
  await service.close();
});

test('several sources without printed sizes are still refused before anything is downloaded', async () => {
  const engine = backend({});
  const service = adapter.createTorrentAdapter({ backend: 'http://127.0.0.1:3030', authorization: 'Basic x', fetcher: engine.fetcher,
    provider: async () => [{ infoHash: hash('a'), fileIdx: 0 }, { infoHash: hash('b'), fileIdx: 0 }] });
  await assert.rejects(service.resolve('series', 'tt0388629:21:95', { filename: name }), /ambiguous_source/);
  assert.deepEqual(engine.added, []);
  await service.close();
});

test('a preferred source is tried first and excluded sources are never added', async () => {
  const hint = adapter.displayedSize('💾 1.36 GB').bytes;
  const engine = backend({ [hash('a')]: Math.round(hint), [hash('b')]: Math.round(hint) });
  const service = adapter.createTorrentAdapter({ backend: 'http://127.0.0.1:3030', authorization: 'Basic x', fetcher: engine.fetcher, maxMediaBytes: 8 * 1024 ** 3,
    provider: async () => [{ infoHash: hash('a'), fileIdx: 0, sizeHint: hint }, { infoHash: hash('b'), fileIdx: 0, sizeHint: hint }] });
  assert.deepEqual(Object.keys(await service.resolve('series', 'tt0388629:21:95', { filename: name }, { prefer: hash('b') })), [hash('b')]);
  assert.deepEqual(Object.keys(await service.resolve('series', 'tt0388629:21:95', { filename: name }, { exclude: [hash('b')] })), [hash('a')]);
  assert.deepEqual(engine.added, [hash('b'), hash('a')]);
  await assert.rejects(service.resolve('series', 'tt0388629:21:95', { filename: name }, { exclude: [hash('a'), hash('b')] }), /source_swarm_unavailable/);
  await assert.rejects(service.resolve('series', 'tt0388629:21:95', { filename: name }, { prefer: '../x' }), /invalid_source_hint/);
  await service.close();
});
