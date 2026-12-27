import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import type { Config } from './types.js';
import { SafeError } from './types.js';

/** Two reads of 12 s: a healthy swarm answers well within that, a mute one fails in about 25 s instead of 60. */
export const DISCOVERY_READ = { attempts: 2, timeoutMs: 12000 };

export function validateConfig(input: Config): Config {
  const engine = new URL(input.engineUrl);
  const base = new URL(input.publicBaseUrl);
  if (!['http:', 'https:'].includes(engine.protocol) || !isIP(engine.hostname) || engine.username || engine.password || engine.search || engine.hash || engine.pathname !== '/') throw new SafeError('invalid_engine_config');
  if (input.engineMode !== undefined && !['stremio', 'torrent'].includes(input.engineMode)) throw new SafeError('invalid_engine_mode');
  if (input.engineMode === 'torrent' && engine.origin !== 'http://127.0.0.1:11470') throw new SafeError('local_torrent_engine_required');
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== '/') throw new SafeError('invalid_public_base');
  if (!isIP(input.bindHost) || !Number.isInteger(input.port) || input.port < 1024 || input.port > 65535) throw new SafeError('invalid_listener');
  if (!Array.isArray(input.allowedClients) || !input.allowedClients.length || input.allowedClients.some(ip => !isIP(ip))) throw new SafeError('invalid_clients');
  if (!/^[a-f0-9]{64}$/.test(input.token)) throw new SafeError('invalid_installation_key');
  if (!input.ffmpegPath.startsWith('/') || !input.cacheDirectory.startsWith('/')) throw new SafeError('absolute_paths_required');
  if (input.supportUrl !== undefined) {
    const support = new URL(input.supportUrl);
    if (support.protocol !== 'https:' || !['buymeacoffee.com', 'www.buymeacoffee.com'].includes(support.hostname) || support.port || support.username || support.password || support.search || support.hash || !/^\/[a-zA-Z0-9_-]{1,80}\/?$/.test(support.pathname)) throw new SafeError('invalid_support_url');
  }
  if (input.searchesPerHour !== undefined && (!Number.isInteger(input.searchesPerHour) || input.searchesPerHour < 1 || input.searchesPerHour > 120)) throw new Error('invalid_searches_per_hour');
  if (input.discoveryRead !== undefined) {
    const { attempts, timeoutMs } = input.discoveryRead;
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > 3 || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 20000) throw new SafeError('invalid_discovery_read');
  }
  return { ...input, engineUrl: engine.origin, publicBaseUrl: base.origin, cacheDirectory: resolve(input.cacheDirectory) };
}

/** Operator override of the listing reads (SSB_DISCOVERY_READ_ATTEMPTS, SSB_DISCOVERY_READ_TIMEOUT_S); validateConfig bounds it. */
export function withDiscoveryEnv(config: Config, environment: NodeJS.ProcessEnv = process.env): Config {
  if (environment.SSB_SEARCHES_PER_HOUR) config = { ...config, searchesPerHour: Number(environment.SSB_SEARCHES_PER_HOUR) };
  if (!environment.SSB_DISCOVERY_READ_ATTEMPTS && !environment.SSB_DISCOVERY_READ_TIMEOUT_S) return config;
  return { ...config, discoveryRead: { attempts: Number(environment.SSB_DISCOVERY_READ_ATTEMPTS ?? DISCOVERY_READ.attempts), timeoutMs: Number(environment.SSB_DISCOVERY_READ_TIMEOUT_S ?? DISCOVERY_READ.timeoutMs / 1000) * 1000 } };
}
export async function loadConfig(path = process.env.ADDON_CONFIG || 'config.local.json', environment: NodeJS.ProcessEnv = process.env): Promise<Config> {
  const config = JSON.parse(await readFile(path, 'utf8')) as Config;
  if (environment.ADDON_PUBLIC_BASE_URL) config.publicBaseUrl = environment.ADDON_PUBLIC_BASE_URL;
  return validateConfig(withDiscoveryEnv(config, environment));
}
