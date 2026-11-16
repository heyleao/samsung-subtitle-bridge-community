import { readFile } from 'node:fs/promises';
import { validateConfig } from '../config.js';
import { openHostedState } from './state.js';
import { HostedService } from './service.js';
import { hostedHttp } from './http.js';

process.umask(0o077);
const config = validateConfig(JSON.parse(await readFile(process.env.HOSTED_CONFIG || '/run/secrets/hosted_config.json', 'utf8')));
const invite = (await readFile(process.env.HOSTED_INVITE_FILE || '/run/secrets/hosted_invite', 'utf8')).trim();
const state = await openHostedState(config.cacheDirectory);
const service = new HostedService(config, state);
await service.housekeep();
const server = hostedHttp(service, invite);
await new Promise<void>((yes, no) => { server.once('error', no); server.listen(config.port, config.bindHost, yes); });
let stopping = false;
async function stop() {
  if (stopping) return; stopping = true;
  const closed = new Promise<void>(yes => server.close(() => yes()));
  await closed; await service.close();
}
process.on('SIGTERM', () => { void stop(); });
process.on('SIGINT', () => { void stop(); });
console.info('hosted_preview_ready');
