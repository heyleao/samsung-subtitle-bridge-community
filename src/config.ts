import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import type { Config } from './types.js';
import { SafeError } from './types.js';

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
  return { ...input, engineUrl: engine.origin, publicBaseUrl: base.origin, cacheDirectory: resolve(input.cacheDirectory) };
}

export async function loadConfig(path = process.env.ADDON_CONFIG || 'config.local.json', environment: NodeJS.ProcessEnv = process.env): Promise<Config> {
  const config = JSON.parse(await readFile(path, 'utf8')) as Config;
  if (environment.ADDON_PUBLIC_BASE_URL) config.publicBaseUrl = environment.ADDON_PUBLIC_BASE_URL;
  return validateConfig(config);
}
