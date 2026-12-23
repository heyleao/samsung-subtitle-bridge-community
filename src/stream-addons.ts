import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { SafeError } from './types.js';

/** Stream addons an installation chose as its source of torrents. Their addresses can carry credentials. */
export const MAX_STREAM_ADDONS = 5;
const MAX_URL = 1500;
export const DEFAULT_ADDON = 'https://torrentio.strem.fun/manifest.json';

/** slot: 1-based position in the list, the only way an address is ever named back to the user. */
export class AddonError extends SafeError { constructor(code: string, readonly slot: number) { super(code); } }

// --- Addresses ---
const DEBRID = new Set(['realdebrid', 'premiumize', 'alldebrid', 'debridlink', 'easydebrid', 'offcloud', 'torbox', 'putio', 'highway', 'debridoptions']);
const credentialName = (name: string) => DEBRID.has(name.toLowerCase()) || /key|token|pass|secret|debrid|auth|login|user|cookie|session/i.test(name);
/** A value that is not plain words or options: an encoded configuration or a credential. */
const opaque = (value: string) => /[{}"]/.test(value) || value.split(/[,;:|=\s]/).some(part => part.length >= 32 || part.length >= 20 && /\d|[a-z][A-Z]/.test(part));

/**
 * Normalizes an addon manifest address and removes recognised debrid credentials: with them the
 * addon answers with ready-made links, which have no torrent to read, so they only do harm here.
 * An address whose configuration cannot be read is refused unless the operator accepts storing it.
 */
export function addonAddress(input: unknown, allowPrivateConfig = false): { url: string; removed: boolean } {
  if (typeof input !== 'string' || !input.trim() || input.length > MAX_URL) throw new SafeError('invalid_addon_url');
  let url: URL;
  try { url = new URL(input.trim().replace(/^stremio:\/\//i, 'https://')); } catch { throw new SafeError('invalid_addon_url'); }
  const host = url.hostname;
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/manifest.json')) throw new SafeError('invalid_addon_url');
  if (isIP(host.replace(/^\[|\]$/g, '')) || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || /\.(local|localhost|internal|lan|home|arpa|test|invalid|onion)$/.test(host)) throw new SafeError('addon_private_address');
  let removed = false;
  const segments: string[] = [];
  for (const raw of url.pathname.split('/').slice(1, -1)) {
    let text: string;
    try { text = decodeURIComponent(raw); } catch { throw new SafeError('invalid_addon_url'); }
    if (!text || /[\x00-\x1f/\\]/.test(text) || text === '.' || text === '..') throw new SafeError('invalid_addon_url');
    const kept = text.split('|').filter(option => { const drop = option.includes('=') && credentialName(option.slice(0, option.indexOf('='))); removed ||= drop; return !drop; });
    if (!kept.length) continue;
    if (!allowPrivateConfig && kept.some(opaque)) throw new SafeError('addon_private_config');
    segments.push(kept.length === text.split('|').length ? raw : encodeURIComponent(kept.join('|')));
  }
  return { url: `https://${host}/${segments.map(s => s + '/').join('')}manifest.json`, removed };
}
export function addonList(input: unknown, allowPrivateConfig = false): { urls: string[]; removed: boolean } {
  if (input === undefined || input === null) return { urls: [], removed: false };
  if (!Array.isArray(input) || input.length > MAX_STREAM_ADDONS) throw new SafeError('invalid_addon_count');
  const urls: string[] = [];
  let removed = false;
  for (const [index, value] of input.entries()) {
    try { const address = addonAddress(value, allowPrivateConfig); removed ||= address.removed; if (!urls.includes(address.url)) urls.push(address.url); }
    catch (error) { throw error instanceof SafeError ? new AddonError(error.code, index + 1) : error; }
  }
  // The default on its own is what an installation without a list already uses.
  return { urls: urls.length === 1 && urls[0] === DEFAULT_ADDON ? [] : urls, removed };
}

// --- Network ---
const blocked = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) blocked.addSubnet(net, bits, 'ipv4');
// Only global unicast IPv6 is reachable, without the ranges that tunnel or embed an IPv4 address.
const global6 = new BlockList(); global6.addSubnet('2000::', 3, 'ipv6');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blocked.addSubnet(net, bits, 'ipv6');
export function publicAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4 ? !blocked.check(address, 'ipv4') : family === 6 ? global6.check(address, 'ipv6') && !blocked.check(address, 'ipv6') : false;
}
type Lookup = (hostname: string, options: { all: true }, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;
export type AddonTransport = { lookup?: Lookup; request?: typeof httpsRequest };
export type AddonJson = (url: string, options: { timeoutMs: number; maxBytes: number }) => Promise<unknown>;
/**
 * GET of a JSON document from a public address. The check runs on the addresses the socket will
 * use, so a name that resolves elsewhere later cannot reach the local network; redirects are refused.
 */
export function addonFetcher({ lookup = dnsLookup as Lookup, request = httpsRequest }: AddonTransport = {}): AddonJson {
  return (url, { timeoutMs, maxBytes }) => new Promise((resolve, reject) => {
    const fail = (error: unknown, code = 'addon_unavailable') => reject(error instanceof SafeError ? error : new SafeError(error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name) ? 'addon_timeout' : code));
    try {
      const target = new URL(url);
      if (target.protocol !== 'https:' || isIP(target.hostname.replace(/^\[|\]$/g, ''))) throw new SafeError('addon_private_address');
      const call = request(target, {
        method: 'GET', agent: false, signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json', 'user-agent': 'samsung-subtitle-bridge' },
        lookup: (hostname: string, options: { all?: boolean }, callback: (error: Error | null, address: string | LookupAddress[], family?: number) => void) => lookup(hostname, { all: true }, (error, addresses) => {
          if (error) return callback(error, []);
          if (!addresses.length || addresses.some(a => !publicAddress(a.address))) return callback(new SafeError('addon_private_address'), []);
          if (options.all) callback(null, addresses); else callback(null, addresses[0]!.address, addresses[0]!.family);
        }),
      } as Parameters<typeof httpsRequest>[1], response => {
        if (response.statusCode !== 200) { response.destroy(); return fail(undefined); }
        const chunks: Buffer[] = []; let size = 0;
        response.on('data', (chunk: Buffer) => { size += chunk.length; if (size > maxBytes) { fail(new SafeError('addon_response_budget')); response.destroy(); } else chunks.push(chunk); });
        response.on('error', fail); response.on('aborted', () => fail(undefined));
        response.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { fail(undefined, 'addon_invalid_response'); } });
      });
      call.on('error', fail); call.end();
    } catch (error) { fail(error); }
  });
}
/** Every address must answer with a manifest that offers streams before it is stored. */
export async function checkManifests(urls: string[], json: AddonJson): Promise<void> {
  const results = await Promise.allSettled(urls.map(async url => {
    const manifest = await json(url, { timeoutMs: 8000, maxBytes: 512 * 1024 }) as { id?: unknown; resources?: unknown } | null;
    if (!manifest || typeof manifest.id !== 'string' || !Array.isArray(manifest.resources)) throw new SafeError('addon_invalid_response');
    if (!manifest.resources.some(r => r === 'stream' || r && typeof r === 'object' && r.name === 'stream')) throw new SafeError('addon_without_streams');
  }));
  for (const [index, result] of results.entries()) if (result.status === 'rejected') throw new AddonError(result.reason instanceof SafeError ? result.reason.code : 'addon_unavailable', index + 1);
}

// --- Storage ---
/** AES-256-GCM with a key derived from a server secret kept outside the database, bound to one installation. */
export class AddonVault {
  private readonly key: Buffer;
  constructor(secret: string, readonly allowPrivateConfig = false) {
    if (!/^[a-f0-9]{64}$/.test(secret)) throw new SafeError('addon_secret_required');
    this.key = Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'hex'), Buffer.alloc(0), 'ssb-stream-addons-v1', 32));
  }
  seal(owner: string, urls: string[]): string {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(owner));
    const body = Buffer.concat([cipher.update(JSON.stringify(urls), 'utf8'), cipher.final()]);
    return 'v1.' + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  }
  open(owner: string, sealed: string): string[] {
    try {
      const data = Buffer.from(sealed.slice(3), 'base64url');
      if (!sealed.startsWith('v1.') || data.length < 29) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(owner)); decipher.setAuthTag(data.subarray(12, 28));
      return addonList(JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')), true).urls;
    } catch { throw new SafeError('addon_settings_unreadable'); }
  }
}

// --- Configuration page (shared by the private and the public form) ---
export const addonField = `<label>Addons de streams (opcional, até 5, um endereço por linha) / Stream addons (optional, up to 5, one address per line)<textarea id="addons" rows="4" spellcheck="false" autocomplete="off" aria-describedby="addons-help">${DEFAULT_ADDON}</textarea></label><p id="addons-help" class="help">O bridge procura o arquivo só nos addons desta lista. Chaves de debrid são retiradas do endereço: com elas o addon não informa o torrent. / Only these addons are searched. Debrid keys are removed from the address.</p>`;
export const addonStyle = 'textarea{box-sizing:border-box;width:100%;padding:12px;font:14px ui-monospace,monospace;border:1px solid #62676b;border-radius:4px;background:#252a2c;color:#fff;resize:vertical;overflow-wrap:anywhere}.help{font-size:14px;color:#b9c0c3;margin-top:-8px}';
export const addonScript = String.raw`const addonProblems={invalid_addon_url:'use o endereço https que termina em /manifest.json / use the https address ending in /manifest.json',invalid_addon_count:'use no máximo 5 addons / use at most 5 addons',addon_private_address:'o endereço precisa ser público / the address must be public',addon_private_config:'este endereço traz configuração privada, que não é guardada / this address carries private settings, which are not stored',addon_without_streams:'este addon não oferece streams / this addon offers no streams'};
function readAddons(){return document.getElementById('addons').value.split(/\s+/).filter(Boolean)}
async function installFailure(response){const f=await response.json().catch(()=>({}));const error=Error('install');if(typeof f.error==='string'&&/addon/.test(f.error))error.help='Addon'+(Number.isInteger(f.slot)?' '+f.slot:'')+': '+(addonProblems[f.error]||'não respondeu como esperado, tente de novo / did not answer as expected, try again')+'.';return error}
`;
