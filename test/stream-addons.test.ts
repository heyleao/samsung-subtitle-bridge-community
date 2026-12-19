import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../src/engine.js';
import { HostedState } from '../src/hosted/state.js';
import { HostedService, type MediaRequest, type RequestDiagnostics } from '../src/hosted/service.js';
import { hostedHttp } from '../src/hosted/http.js';
import { PublicRegistration, registrationPage, registrationScript } from '../src/hosted/registration.js';
import { requestLog, setRequestLogSink } from '../src/hosted/request-log.js';
import { AddonVault, DEFAULT_ADDON, addonAddress, addonFetcher, addonList, checkManifests, publicAddress, type AddonJson } from '../src/stream-addons.js';
import type { SourceSearch } from '../src/source-search.js';
import { SafeError, type Config, type MediaFile, type SubtitleTrack } from '../src/types.js';

const adapter = await import(new URL('../../torrent-engine/adapter.ts', import.meta.url).href);
const hash = (c: string) => c.repeat(40), name = 'Movie.2026.1080p.WEB.mkv', SIZE = 2 * 1024 ** 3, none = { name: 0, size: 0, hash: 0 };
const KEY = 'ABCDEFGH1234567890SECRETKEY', SECRET = '5'.repeat(64), FIRST = 'https://one.example.com/manifest.json', SECOND = 'https://two.example.com/lang=pt/manifest.json';
const code = (run: () => unknown) => { try { run(); return 'ok'; } catch (error) { return (error as SafeError).code; } };

test('addon addresses are normalized, and unusable or private ones refused', () => {
  assert.equal(addonAddress(' stremio://One.Example.com/manifest.json ').url, FIRST);
  const options = 'https://torrentio.strem.fun/providers=yts,1337x,comando,bludv,micoleaodublado%7Csort=qualitysize%7Cqualityfilter=scr,cam/manifest.json';
  assert.deepEqual(addonAddress(options), { url: options, removed: false });
  for (const bad of ['', 5, 'x', 'http://one.example.com/manifest.json', 'https://one.example.com/', 'https://u:p@one.example.com/manifest.json', 'https://one.example.com:8443/manifest.json', FIRST + '?k=1', FIRST + '#a', 'https://one.example.com/a%2F..%2Fb/manifest.json', 'https://one.example.com/' + 'a/'.repeat(800) + 'manifest.json']) assert.equal(code(() => addonAddress(bad)), 'invalid_addon_url', String(bad).slice(0, 80));
  for (const bad of ['127.0.0.1', '192.168.1.5', '2130706433', '0x7f.1', '[::1]', '[2606:4700::1]', '8.8.8.8', 'localhost', 'nas.local', 'db.internal', 'x.home.arpa', 'one.example.com.']) assert.equal(code(() => addonAddress(`https://${bad}/manifest.json`)), 'addon_private_address', bad);
});

test('debrid credentials are removed; configuration that cannot be read is refused unless the operator allows it', () => {
  for (const service of ['realdebrid', 'premiumize', 'alldebrid', 'debridlink', 'easydebrid', 'offcloud', 'torbox', 'putio', 'RealDebrid', 'apikey'])
    assert.deepEqual(addonAddress(`https://torrentio.strem.fun/providers=comando,bludv|debridoptions=nocatalog|${service}=${KEY}/manifest.json`), { url: 'https://torrentio.strem.fun/providers%3Dcomando%2Cbludv/manifest.json', removed: true });
  assert.deepEqual(addonAddress(`https://torrentio.strem.fun/realdebrid=${KEY}/manifest.json`), { url: DEFAULT_ADDON, removed: true });
  for (const config of ['eyJkZWJyaWRBcGlLZXkiOiJhYmMifQ', 'D-8f3kJ29dkfLq02kdkfj48dkslq', '%7B%22k%22%3A1%7D', `lang=${KEY}`, '0b0e1c5e-6a3e-4f4e-9d0a-0123456789ab']) {
    const url = `https://one.example.com/${config}/manifest.json`;
    assert.equal(code(() => addonAddress(url)), 'addon_private_config', config);
    assert.equal(addonAddress(url, true).url, url);
  }
});

test('lists hold up to five addons, name the failing slot, and treat the default alone as no list', () => {
  assert.deepEqual(addonList(undefined), { urls: [], removed: false });
  assert.deepEqual(addonList([DEFAULT_ADDON]).urls, []);
  assert.deepEqual(addonList([FIRST, FIRST, DEFAULT_ADDON]).urls, [FIRST, DEFAULT_ADDON]);
  assert.equal(code(() => addonList(Array(6).fill(FIRST))), 'invalid_addon_count');
  assert.equal(code(() => addonList('x')), 'invalid_addon_count');
  assert.throws(() => addonList([FIRST, 'https://10.0.0.1/manifest.json']), { code: 'addon_private_address', slot: 2 });
});

test('only public unicast addresses may be contacted', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'ff02::1', 'x']) assert.equal(publicAddress(ip), false, ip);
  for (const ip of ['1.1.1.1', '172.32.0.1', '2606:4700::1111']) assert.equal(publicAddress(ip), true, ip);
});

/** Runs the real fetcher against a local server: the stub dials it only after the fetcher accepted the resolved address. */
async function withRemote(answer: (path: string) => { status?: number; body?: string; hang?: boolean; headers?: Record<string, string> }, addresses: string[], run: (json: AddonJson, hits: string[]) => Promise<void>) {
  const hits: string[] = [];
  const server = createServer((request, response) => { hits.push(request.url!); const a = answer(request.url!); if (a.hang) return; response.writeHead(a.status ?? 200, a.headers).end(a.body ?? '{}'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const request = ((url: URL, options: any, callback: any) => httpRequest({ host: url.hostname, path: url.pathname, port, headers: options.headers, signal: options.signal,
    lookup: (host: string, wanted: any, done: any) => options.lookup(host, wanted, (error: Error | null) => error ? done(error) : wanted.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)) } as any, callback)) as any;
  try { await run(addonFetcher({ request, lookup: (_host, _options, done) => done(null, addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 }))) }), hits); }
  finally { server.closeAllConnections(); server.close(); }
}
const limits = { timeoutMs: 2000, maxBytes: 1000 };

test('a name resolving to a private address is never contacted; redirects, slow and oversized answers fail', async () => {
  for (const addresses of [['127.0.0.1'], ['1.1.1.1', '10.0.0.1'], ['::ffff:192.168.0.1'], []]) await withRemote(() => ({}), addresses, async (json, hits) => {
    await assert.rejects(json(FIRST, limits), { code: 'addon_private_address' }); assert.deepEqual(hits, []);
  });
  await withRemote(path => path.startsWith('/move') ? { status: 302, headers: { location: 'https://10.0.0.1/' } } : path.startsWith('/big') ? { body: JSON.stringify('x'.repeat(2000)) } : path.startsWith('/slow') ? { hang: true } : path.startsWith('/html') ? { body: '<html>' } : { body: '{"a":1}' }, ['1.1.1.1'], async json => {
    assert.deepEqual(await json(FIRST, limits), { a: 1 });
    await assert.rejects(json('https://one.example.com/move', limits), { code: 'addon_unavailable' });
    await assert.rejects(json('https://one.example.com/big', limits), { code: 'addon_response_budget' });
    await assert.rejects(json('https://one.example.com/html', limits), { code: 'addon_invalid_response' });
    await assert.rejects(json('https://one.example.com/slow', { ...limits, timeoutMs: 50 }), { code: 'addon_timeout' });
    await assert.rejects(json('https://127.0.0.1/manifest.json', limits), { code: 'addon_private_address' });
  });
});

test('a manifest must declare the stream resource', async () => {
  const answering = (value: unknown): AddonJson => async () => value;
  await checkManifests([FIRST], answering({ id: 'a', resources: ['stream'] }));
  await checkManifests([FIRST], answering({ id: 'a', resources: ['catalog', { name: 'stream', types: ['movie'] }] }));
  await assert.rejects(checkManifests([FIRST], answering({ id: 'a', resources: ['subtitles', null] })), { code: 'addon_without_streams', slot: 1 });
  await assert.rejects(checkManifests([FIRST], answering([])), { code: 'addon_invalid_response' });
  await assert.rejects(checkManifests([FIRST, SECOND], async url => { if (url === SECOND) throw new Error(`failed ${SECOND}`); return { id: 'a', resources: ['stream'] }; }), (error: any) => error.code === 'addon_unavailable' && error.slot === 2 && !String(error.message).includes('example'));
});

test('stored addresses are encrypted, bound to the installation and the server secret', () => {
  const vault = new AddonVault(SECRET), sealed = vault.seal('owner-a', [FIRST, SECOND]);
  assert.deepEqual(vault.open('owner-a', sealed), [FIRST, SECOND]);
  assert.notEqual(vault.seal('owner-a', [FIRST, SECOND]), sealed);
  assert.ok(!Buffer.from(sealed.slice(3), 'base64url').toString('latin1').includes('example'));
  const flipped = Buffer.from(sealed.slice(3), 'base64url'); flipped[flipped.length - 1]! ^= 1;
  for (const open of [() => vault.open('owner-b', sealed), () => new AddonVault('6'.repeat(64)).open('owner-a', sealed), () => vault.open('owner-a', 'v1.' + flipped.toString('base64url')), () => vault.open('owner-a', 'v1.')]) assert.equal(code(open), 'addon_settings_unreadable');
  assert.equal(code(() => new AddonVault('short')), 'addon_secret_required');
});

const stream = (infoHash: string, filename: string, extra: object = {}) => ({ infoHash, fileIdx: 0, title: `${filename}\n💾 2 GB`, behaviorHints: { filename }, ...extra });
/** rqbit stand-in whose files read as zeros. */
function backend(files: Record<string, { name: string; length: number }>, added: string[] = []) {
  const states = new Map<string, string>(), reply = (value: unknown) => new Response(JSON.stringify(value));
  return (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input)), path = url.pathname;
    if (url.protocol === 'https:') throw new Error('default provider must not be asked');
    if (path === '/torrents' && init.method === 'POST') { const h = String(init.body).slice(-40); added.push(h); states.set(h, 'paused'); return reply({ details: { info_hash: h, files: [files[h]] } }); }
    if (path === '/torrents') return reply({ torrents: [] });
    const [, , h, action] = path.split('/');
    if (action === 'stats') return reply({ state: states.get(h!) });
    if (action === 'start') states.set(h!, 'live');
    return reply({});
  }) as unknown as typeof fetch;
}

test('every chosen addon is searched at once, and one match among them is enough', async () => {
  const asked: string[] = [], added: string[] = [];
  let answers: Record<string, unknown> = {};
  const addonJson: AddonJson = async url => { asked.push(url); const value = answers[new URL(url).hostname]; if (value instanceof Error) throw value; return value; };
  const service = adapter.createTorrentAdapter({ backend: 'http://127.0.0.1:3030', authorization: 'Basic x', fetcher: backend({ [hash('a')]: { name, length: SIZE }, [hash('b')]: { name, length: SIZE } }, added), addonJson, maxMediaBytes: 8 * 1024 ** 3, port: 0 });
  const engine = new Engine(`http://127.0.0.1:${await service.listen()}`, fetch, 'torrent');
  const addons = [FIRST, SECOND, 'https://torrentio.strem.fun/manifest.json'];
  const run = async (extra: object = {}) => { let search: SourceSearch | undefined; const result = await engine.resolve({ filename: name }, { type: 'movie', id: 'tt1:1:2', addons, ...extra }, s => { search = s; }).then(f => f.engine, e => e.code); return { result, search }; };
  try {
    answers = { 'one.example.com': new SafeError('addon_timeout'), 'two.example.com': { streams: [{ url: `https://debrid.example/${KEY}`, behaviorHints: { filename: name } }, stream(hash('c'), name, { fileIdx: undefined }), stream(hash('a'), name)] }, 'torrentio.strem.fun': { streams: [stream(hash('a'), name), stream(hash('d'), 'Else.mkv')] } };
    const found = await run();
    assert.equal(found.result, hash('a'));
    assert.deepEqual(asked.sort(), ['https://one.example.com/stream/movie/tt1%3A1%3A2.json', 'https://torrentio.strem.fun/stream/movie/tt1%3A1%3A2.json', 'https://two.example.com/lang=pt/stream/movie/tt1%3A1%3A2.json']);
    const row = (slot: number, host: string, outcome: string, streams: number, infohash: number, usable: number, url_only: number, named: number) => ({ slot, host, outcome, streams, infohash, usable, url_only, named });
    assert.deepEqual(found.search, { provider: 'addons', searches: 1, listed: 5, named: 2, candidates: 1, tested: 1, mismatch: none, addons: [row(1, 'other', 'timeout', 0, 0, 0, 0, 0), row(2, 'other', 'ok', 3, 2, 1, 1, 2), row(3, 'torrentio.strem.fun', 'ok', 2, 2, 2, 0, 1)] });
    await engine.release();
    // A list that only offers debrid links finds nothing, and the links are never opened.
    answers = { 'one.example.com': { streams: [{ url: 'https://debrid.example/x' }] }, 'two.example.com': { nope: 1 }, 'torrentio.strem.fun': { streams: [] } };
    const links = await run();
    assert.equal(links.result, 'exact_source_not_found');
    assert.deepEqual(links.search!.addons!.map(a => [a.outcome, a.url_only]), [['ok', 1], ['invalid', 0], ['ok', 0]]);
    answers = Object.fromEntries(['one.example.com', 'two.example.com', 'torrentio.strem.fun'].map(h => [h, new SafeError('addon_unavailable')]));
    assert.equal((await run()).result, 'source_provider_unavailable');
    // A source the catalog already verified is opened without asking anyone, and must still be the same file.
    asked.length = 0;
    const known = (size: number): MediaFile => ({ engine: hash('b'), index: 0, filename: name, size, selected: true });
    assert.deepEqual(await run({ addons: undefined, prefer: hash('b'), known: known(SIZE) }), { result: hash('b'), search: undefined });
    assert.equal((await run({ addons: undefined, known: known(SIZE + 1) })).result, 'source_identity_mismatch');
    assert.deepEqual(asked, []);
    assert.equal((await run({ addons: ['https://127.0.0.1/manifest.json'] })).result, 'torrent_source_unavailable');
  } finally { await service.close(); }
});

const config = (dir: string): Config => ({ engineUrl: 'http://127.0.0.1:11470', engineMode: 'torrent', publicBaseUrl: 'https://bridge.example.com', bindHost: '127.0.0.1', port: 7019, allowedClients: ['127.0.0.1'], token: 'd'.repeat(64), cacheDirectory: dir, ffmpegPath: '/usr/bin/ffmpeg' });
const track: SubtitleTrack = { number: 3, codec: 'S_TEXT/ASS', language: 'eng', lang: 'eng', label: 'English', fingerprint: 'f'.repeat(64) };
const media: MediaFile = { engine: hash('a'), index: 0, filename: name, size: SIZE, selected: true };
type Ops = NonNullable<ConstructorParameters<typeof HostedService>[2]>;
async function withService(operations: Partial<Ops>, run: (service: HostedService, state: HostedState, dir: string) => Promise<void>, vault = new AddonVault(SECRET)) {
  const dir = await mkdtemp(join(tmpdir(), 'addons-')), state = new HostedState(dir);
  const service = new HostedService(config(dir), state, { resolve: async () => media, discover: async () => [track], extract: async () => { throw new SafeError('extraction_cancelled'); }, ...operations }, vault);
  try { await run(service, state, dir); } finally { await service.close(); await rm(dir, { recursive: true }); }
}
const request: MediaRequest = { type: 'movie', id: 'tt1', extra: { filename: name } };

test('each installation searches its own addons; those without a list search exactly as before', async () => {
  const hints: unknown[] = [];
  let find = false;
  await withService({ resolve: async (_request, hint) => { hints.push(hint); await new Promise(yes => setTimeout(yes, 10)); if (!hint?.addons && !hint?.prefer && !find) throw new SafeError('exact_source_not_found'); return media; } }, async (service, state) => {
    const plain = state.createInstallation(['eng']), own = state.createInstallation(['eng']);
    state.setAddons(own.installation.id, service.vault!.seal(own.installation.id, [FIRST]));
    const a: RequestDiagnostics = {}, b: RequestDiagnostics = {};
    const [, listed] = await Promise.all([service.subtitles(plain.installation, request, plain.token, a), service.subtitles(own.installation, request, own.token, b)]);
    assert.equal(a.code, 'exact_source_not_found'); assert.equal(b.code, undefined, 'a simultaneous search elsewhere does not fail this one');
    assert.deepEqual(hints.slice(0, 2), [undefined, { addons: [FIRST] }]);
    // The shared catalog now serves the other installation, and extraction opens the very source it names.
    const shared = await service.subtitles(plain.installation, request, plain.token);
    assert.match(shared.subtitles[0]!.id, /^ssb-eng-/);
    const [, catalogKey, key] = new URL(listed.subtitles[0]!.url).pathname.match(/subtitle\/([a-f0-9]{64})\/([a-f0-9]{64})\.srt$/)!;
    await assert.rejects(service.caption(plain.installation, catalogKey!, key!));
    assert.deepEqual(hints.at(-1), { prefer: media.engine, known: media });
    find = true;
    const other = { ...request, id: 'tt2' }, found = await service.subtitles(plain.installation, other, plain.token);
    const ids = new URL(found.subtitles[0]!.url).pathname.match(/subtitle\/([a-f0-9]{64})\/([a-f0-9]{64})\.srt$/)!;
    await assert.rejects(service.caption(plain.installation, ids[1]!, ids[2]!));
    assert.deepEqual(hints.at(-1), { prefer: media.engine });
  });
});

async function withHttp(service: HostedService, json: AddonJson, run: (base: string) => Promise<void>, registration?: PublicRegistration) {
  const server = hostedHttp(service, SECRET, registration, false, json);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); } finally { server.closeAllConnections(); server.close(); }
}
const good: AddonJson = async () => ({ id: 'a', resources: ['stream'] });

test('installing with addons stores them sealed and never returns, logs or keeps a credential', async () => {
  const lines: string[] = [];
  setRequestLogSink(line => lines.push(line));
  let seen: string[] | undefined;
  try {
    await withService({ resolve: async (_request, hint, searched) => {
      seen = hint?.addons;
      searched!({ provider: 'addons', searches: 1, listed: 1, named: 0, candidates: 0, tested: 0, mismatch: none, addons: [{ slot: 1, host: `user-${KEY}.example.com`, outcome: SECOND as never, streams: 1, infohash: 0, usable: 0, url_only: 1, named: 0, url: SECOND } as never] });
      throw new SafeError('exact_source_not_found');
    } }, async (service, state, dir) => withHttp(service, good, async base => {
      const post = (addons: unknown, key = SECRET) => fetch(base + '/installations', { method: 'POST', headers: { 'x-install-key': key }, body: JSON.stringify({ languages: ['eng'], addons }) });
      const bodies: string[] = [];
      const created = await post([`https://torrentio.strem.fun/providers=comando|realdebrid=${KEY}/manifest.json`, SECOND]);
      assert.equal(created.status, 201);
      bodies.push(await created.clone().text());
      const data = await created.json() as { manifestUrl: string; credentialsRemoved?: boolean };
      assert.equal(data.credentialsRemoved, true);
      const path = new URL(data.manifestUrl).pathname.replace('/manifest.json', '');
      for (const route of [path + '/manifest.json', `${path}/subtitles/movie/tt1/filename=${name}.json`, '/health.json', '/configure', '/configure.js']) bodies.push(await (await fetch(base + route)).text());
      assert.deepEqual(seen, ['https://torrentio.strem.fun/providers%3Dcomando/manifest.json', SECOND]);
      const refused = await post([FIRST, `https://one.example.com/${KEY}/manifest.json`]);
      assert.equal(refused.status, 400);
      const text = await refused.text(); bodies.push(text);
      assert.deepEqual(JSON.parse(text), { error: 'addon_private_config', slot: 2 });
      assert.equal((await post([], 'x')).status, 403);
      for (const body of bodies) assert.ok(!body.includes(KEY) && !body.includes('two.example.com'));
      state.stats();
      for (const file of (await readdir(dir)).filter(f => f.startsWith('hosted.sqlite'))) { const raw = (await readFile(join(dir, file))).toString('latin1'); assert.ok(!raw.includes(KEY) && !raw.includes('two.example.com'), file); }
      const token = path.slice(1), id = state.authenticate(token)!.id;
      assert.match(state.addons(id)!, /^v1\./); state.revoke(token); assert.equal(state.addons(id), undefined);
    }));
  } finally { setRequestLogSink(line => { process.stdout.write(line + '\n'); }); }
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]!).search.addons, [{ slot: 1, host: 'other', outcome: 'invalid', streams: 1, infohash: 0, usable: 0, url_only: 1, named: 0 }]);
  assert.ok(!lines[0]!.includes(KEY) && !lines[0]!.includes('example.com') && !lines[0]!.includes(name));
});

test('a manifest that fails its check creates no installation, and a body without addons still works', async () => {
  await withService({}, async (service, state) => withHttp(service, async () => ({ id: 'a', resources: ['catalog'] }), async base => {
    const post = (body: object) => fetch(base + '/installations', { method: 'POST', headers: { 'x-install-key': SECRET }, body: JSON.stringify({ languages: ['eng'], ...body }) });
    const refused = await post({ addons: [FIRST] });
    assert.deepEqual([refused.status, await refused.json()], [400, { error: 'addon_without_streams', slot: 1 }]);
    const plain = await post({}); assert.equal(plain.status, 201);
    const user = state.authenticate(new URL((await plain.json() as { manifestUrl: string }).manifestUrl).pathname.slice(1, 65))!;
    assert.equal(state.addons(user.id), undefined);
  }));
});

test('public signup contacts an addon only after the challenge passed', async () => {
  let passes = false; const contacted: string[] = [];
  await withService({}, async (service, state) => {
    const verify = (async () => new Response(JSON.stringify({ success: passes, hostname: 'bridge.example.com', action: 'register', challenge_ts: new Date().toISOString() }))) as unknown as typeof fetch;
    const registration = new PublicRegistration({ enabled: true, siteKey: 'sitekey-1234', secretKey: 'secretkey-1234567890ab', maxInstallations: 5 }, 'https://bridge.example.com', SECRET, state, verify);
    await withHttp(service, async url => { contacted.push(url); return good(url, limits); }, async base => {
      const post = (challenge: string) => new Promise<number>((yes, no) => { const url = new URL(base + '/installations'); const call = httpRequest(url, { method: 'POST', headers: { origin: 'https://bridge.example.com', 'cf-connecting-ip': '203.0.113.9' } }, response => { response.resume(); yes(response.statusCode!); }); call.on('error', no); call.end(JSON.stringify({ languages: ['eng'], challenge, addons: [FIRST] })); });
      assert.equal(await post('a'), 400); assert.deepEqual(contacted, []);
      passes = true;
      assert.equal(await post('b'), 201); assert.deepEqual(contacted, [FIRST]);
    }, registration);
  });
  assert.match(registrationPage('sitekey-1234'), /<textarea id="addons"/);
  assert.doesNotThrow(() => new Function(registrationScript));
});
