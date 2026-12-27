import { readFile } from 'node:fs/promises';
import { validateConfig, withDiscoveryEnv } from '../config.js';
import { openHostedState } from './state.js';
import { HostedService } from './service.js';
import { hostedHttp } from './http.js';
import { AddonVault } from '../stream-addons.js';
import { PublicRegistration, type RegistrationConfig } from './registration.js';

process.umask(0o077);
const config = validateConfig(withDiscoveryEnv(JSON.parse(await readFile(process.env.HOSTED_CONFIG || '/run/secrets/hosted_config.json', 'utf8'))));
const invite = (await readFile(process.env.HOSTED_INVITE_FILE || '/run/secrets/hosted_invite', 'utf8')).trim();
const state = await openHostedState(config.cacheDirectory);
const service = new HostedService(config, state, undefined, new AddonVault(invite, process.env.HOSTED_ADDON_PRIVATE_CONFIG === '1'));
await service.housekeep();
const registrationConfig: RegistrationConfig | undefined = process.env.HOSTED_REGISTRATION_FILE ? JSON.parse(await readFile(process.env.HOSTED_REGISTRATION_FILE, 'utf8')) : undefined;
const registration = registrationConfig?.enabled ? new PublicRegistration(registrationConfig, config.publicBaseUrl, invite, state) : undefined;
const server = hostedHttp(service, invite, registration, process.env.HOSTED_PUBLIC_BETA === '1' && !registration);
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
