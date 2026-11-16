import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createTorrentAdapter, MAX_PARALLEL_RANGES } from './adapter.ts';
import { ownedPieceCache } from './piece-cache.ts';
import { publicDiscoveryTrackers } from './discovery.ts';

const diskCache = process.env.SSB_PIECE_CACHE_MODE === 'disk' ? await ownedPieceCache('/torrent-cache') : undefined;
const password = randomBytes(32).toString('hex');
// Every waiting HTTP range owns an I/O permit; leave permits for piece writes.
const blockingSlots = MAX_PARALLEL_RANGES + 8;
const discovery: string[] = ['--disable-trackers'];
if (process.env.SSB_PUBLIC_TRACKER === 'opentrackr') {
  try {
    const trackers = await publicDiscoveryTrackers();
    const filename = '/tmp/ssb-trackers-' + randomBytes(16).toString('hex') + '.txt';
    await writeFile(filename, trackers.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
    discovery.splice(0, discovery.length, '--trackers-filename', filename, '--peer-connect-timeout', '5s', '--peer-read-write-timeout', '20s');
  } catch { console.warn('public_tracker_discovery_unavailable'); }
}
const child = spawn('/usr/local/bin/rqbit', [
  '-v', 'error', '--http-api-listen-addr', '127.0.0.1:3030', '--http-api-max-upload-size', '1048576',
  '--disable-tcp-listen', '--disable-lsd', ...discovery, '--disable-upnp-port-forward',
  '--disable-dht-persistence', '--ipv4-only', '--peer-limit', '24', '--worker-threads', '1',
  '--max-blocking-threads', String(blockingSlots), '--concurrent-init-limit', '1', '--disable-upload',
  '--ratelimit-download', String((diskCache ? 6 : 4) * 1024 ** 2), '--ratelimit-upload', '65536', '--blocklist-url', 'file:///app/torrent-engine/blocked-peers.txt',
  'server', 'start', '--disable-persistence', '/torrent-cache',
], { env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', RQBIT_HTTP_BASIC_AUTH_USERPASS: `bridge:${password}` }, stdio: ['ignore', 'ignore', 'ignore'] });
const adapter = createTorrentAdapter({ backend: 'http://127.0.0.1:3030', authorization: 'Basic ' + Buffer.from(`bridge:${password}`).toString('base64'),
  ...(diskCache ? { pieceCache: diskCache, maxMediaBytes: 1536 * 1024 ** 2 } : {}) });
let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  await adapter.close().catch(() => {});
  child.kill('SIGTERM');
  setTimeout(() => child.kill('SIGKILL'), 3000).unref();
  process.exitCode = code;
}
child.once('error', () => { console.error('torrent_engine_start_failed'); void stop(1); });
child.once('exit', code => { if (!stopping) { console.error('torrent_engine_stopped'); void stop(code || 1); } });
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
await adapter.listen();
console.info('torrent_adapter_listening_on_loopback');
