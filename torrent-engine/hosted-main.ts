import { spawn } from 'node:child_process';

const engine = spawn(process.execPath, ['--experimental-strip-types', '/app/torrent-engine/main.ts'], { env: { ...process.env, SSB_PIECE_CACHE_MODE: 'disk', SSB_PUBLIC_TRACKER: 'opentrackr' }, stdio: ['ignore', 'inherit', 'inherit'] });
let web: ReturnType<typeof spawn> | undefined;
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  engine.kill('SIGTERM'); web?.kill('SIGTERM');
  setTimeout(() => { engine.kill('SIGKILL'); web?.kill('SIGKILL'); }, 5000).unref();
  process.exitCode = code;
}
engine.once('error', () => stop(1));
engine.once('exit', code => { if (!stopping) stop(code || 1); });
process.once('SIGTERM', () => stop()); process.once('SIGINT', () => stop());
for (let attempt = 0; attempt < 40; attempt++) {
  try { const r = await fetch('http://127.0.0.1:11470/health', { signal: AbortSignal.timeout(1000) }); if (r.ok) break; }
  catch {}
  if (attempt === 39) { stop(1); throw new Error('torrent_engine_not_ready'); }
  await new Promise(yes => setTimeout(yes, 250));
}
if (!stopping) {
  web = spawn(process.execPath, ['/app/dist/src/hosted/main.js'], { stdio: ['ignore', 'inherit', 'inherit'] });
  web.once('error', () => stop(1)); web.once('exit', code => { if (!stopping) stop(code || 1); });
}
