import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Socket } from 'node:net';
import { createAddon } from './addon.js';
import { installationLink } from './install-link.js';
import type { Config } from './types.js';
import { sendSubtitleResponse } from './subtitle-response.js';
import { subtitleRoute } from './subtitle-route.js';

function send(response: ServerResponse, status: number, body: string | Uint8Array, type = 'application/json; charset=utf-8', extraHeaders: Record<string, string> = {}) {
  response.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Cache-Control, Pragma, Range', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'", ...extraHeaders });
  response.end(response.req.method === 'HEAD' ? undefined : body);
}

export function createAddonServer(config: Config, addon = createAddon(config)) {
  const failures = new Map<string, { count: number; reset: number }>();
  let activeRequests = 0, activeDownloads = 0, rejectedBusy = 0;
  const server = createServer((request, response) => {
    if (activeRequests >= 64) { rejectedBusy++; return send(response, 503, '{"error":"server_busy"}', undefined, { 'Retry-After': '2' }); }
    activeRequests++;
    let released = false;
    const release = () => { if (!released) { released = true; activeRequests--; } };
    response.once('close', release); response.once('finish', release);
    void handle(request, response);
  });
  server.on('connection', socket => {
    const address = (socket.remoteAddress || '').replace(/^::ffff:/, '');
    addon.status.http.tcpConnections++;
    addon.status.http.lastConnectionClient = address;
    if (config.allowedClients.includes(address)) addon.status.http.connectionsByClient[address] = (addon.status.http.connectionsByClient[address] || 0) + 1;
  });
  server.on('clientError', (error, socket) => {
    const address = (socket instanceof Socket ? socket.remoteAddress || '' : '').replace(/^::ffff:/, '');
    if (config.allowedClients.includes(address)) {
      const packet = (error as Error & { rawPacket?: Buffer }).rawPacket;
      addon.status.http.protocolErrors++;
      addon.status.http.lastClient = address;
      addon.status.http.lastRoute = packet?.[0] === 0x16 && packet?.[1] === 0x03 ? 'tls_on_http_port' : 'invalid_http';
      addon.status.http.lastSeenAt = new Date().toISOString();
    }
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  server.requestTimeout = 190000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  async function handle(request: IncomingMessage, response: ServerResponse) {
    try {
      const address = (request.socket.remoteAddress || '').replace(/^::ffff:/, '');
      if (!config.allowedClients.includes(address)) {
        addon.status.http.rejectedClients++;
        addon.status.http.lastClient = address;
        addon.status.http.lastRoute = 'client_not_allowed';
        addon.status.http.lastSeenAt = new Date().toISOString();
        return send(response, 403, '{"error":"client_not_allowed"}');
      }
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method || '')) {
        addon.status.http.rejectedMethods++;
        addon.status.http.lastClient = address;
        addon.status.http.lastRoute = 'method_not_allowed';
        addon.status.http.lastSeenAt = new Date().toISOString();
        return send(response, 405, '{"error":"method_not_allowed"}');
      }
      if (request.method === 'HEAD') addon.status.http.headRequests++;
      if (!request.url || request.url.length > 8192) return send(response, 414, '{"error":"request_too_long"}');
      const url = new URL(request.url, config.publicBaseUrl);
      if (url.pathname === '/health.json') {
        addon.status.http.healthChecks++;
        addon.status.http.lastClient = address;
        addon.status.http.lastRoute = 'health';
        addon.status.http.lastSeenAt = new Date().toISOString();
        return send(response, 200, '{"status":"ok","service":"embedded-pt"}');
      }
      const parts = url.pathname.split('/').slice(1);
      const candidate = parts.shift() || '';
      if (parts[0] !== 'status.json') {
        addon.status.http.lastClient = address;
        addon.status.http.lastSeenAt = new Date().toISOString();
        addon.status.http.lastRoute = ['manifest.json', 'subtitles', 'subtitle', 'configure'].includes(parts[0] || '') ? parts[0]! : 'unrecognized';
      }
      const now = Date.now();
      const failed = failures.get(address);
      if (!/^[a-f0-9]{64}$/.test(candidate) || !timingSafeEqual(Buffer.from(candidate), Buffer.from(config.token))) {
        if (failed && failed.reset > now && failed.count > 30) return send(response, 429, '{"error":"rate_limited"}');
        addon.status.http.rejectedKeys++;
        failures.set(address, { count: failed && failed.reset > now ? failed.count + 1 : 1, reset: now + 60000 });
        return send(response, 404, '{"error":"not_found"}');
      }
      if (request.method === 'OPTIONS') {
        addon.status.http.preflightRequests++;
        const targetMethod = request.headers['access-control-request-method'];
        if (targetMethod && targetMethod !== 'GET' && targetMethod !== 'HEAD') return send(response, 400, '{"error":"preflight_method_not_allowed"}');
        const requested = String(request.headers['access-control-request-headers'] || '').toLowerCase().split(',').map(name => name.trim()).filter(Boolean);
        const permitted = ['content-type', 'cache-control', 'pragma', 'range'];
        addon.status.http.lastPreflightHeaderNames = requested.filter(name => /^[a-z0-9-]{1,64}$/.test(name)).slice(0, 16);
        if (requested.length > 16 || requested.some(name => !permitted.includes(name))) return send(response, 400, '{"error":"preflight_headers_not_allowed"}');
        const headers: Record<string, string> = {};
        if (request.headers['access-control-request-private-network'] === 'true') {
          addon.status.http.privateNetworkPreflights++;
          headers['Access-Control-Allow-Private-Network'] = 'true';
        }
        return send(response, 204, '', 'application/json; charset=utf-8', headers);
      }
      if (parts.length === 1 && parts[0] === 'manifest.json') {
        addon.status.http.manifests++;
        return send(response, 200, JSON.stringify(addon.interface.manifest));
      }
      if (parts.length === 1 && parts[0] === 'status.json') return send(response, 200, JSON.stringify({ ...addon.status, lastJob: addon.store.lastJob, metrics: addon.store.metrics, load: { activeRequests, activeDownloads, rejectedBusy } }));
      if (parts.length === 1 && parts[0] === 'configure') {
        const manifest = `${config.publicBaseUrl}/${config.token}/manifest.json`;
        const install = installationLink(manifest).replace(/&/g, '&amp;');
        return send(response, 200, `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Samsung Subtitle Bridge</title><style>body{font:17px system-ui;margin:48px auto;padding:24px;max-width:680px;background:#151718;color:#eee}h1{font-size:27px}a{display:inline-block;background:#3cc9b0;color:#111;padding:12px 18px;border-radius:4px;text-decoration:none;margin:8px 8px 8px 0}code{display:block;overflow-wrap:anywhere;margin-top:24px;font-size:13px}</style><h1>Samsung Subtitle Bridge</h1><a href="${install}">Instalar no Stremio</a><code>${manifest}</code></html>`, 'text/html; charset=utf-8');
      }
      if (parts[0] === 'subtitles' && (parts.length === 3 || parts.length === 4)) {
        const type = parts[1]!;
        if (!['movie', 'series'].includes(type)) return send(response, 400, '{"subtitles":[]}');
        const tail = parts.at(-1)!;
        if (!tail.endsWith('.json')) return send(response, 400, '{"subtitles":[]}');
        const id = decodeURIComponent(parts[2]!.replace(/\.json$/, ''));
        const extra = parts.length === 4 ? Object.fromEntries(new URLSearchParams(parts[3]!.slice(0, -5))) : Object.fromEntries(url.searchParams);
        for (const key of Object.keys(extra)) if (!['filename', 'videoSize', 'videoHash'].includes(key)) delete extra[key];
        const data = await addon.interface.get('subtitles', type, id, extra);
        return send(response, 200, JSON.stringify(data));
      }
      const route = subtitleRoute(parts);
      if (route) {
        const { key, ticket, preview } = route;
        if (activeDownloads >= 16) { rejectedBusy++; return send(response, 503, '{"error":"server_busy"}', undefined, { 'Retry-After': '2' }); }
        activeDownloads++;
        try {
          return await sendSubtitleResponse(request, response, {
            // Older clients may retain preview URLs; never return a finite prefix as a full track.
            wait: () => addon.store.wait(key, ticket),
            onDownload: () => { addon.status.downloads++; },
          });
        } finally { activeDownloads--; }
      }
      addon.status.http.unknownRoutes++;
      return send(response, 404, '{"error":"not_found"}');
    } catch { if (!response.headersSent) send(response, 503, '{"error":"temporarily_unavailable"}'); else response.end(); }
  }
  return { server, addon };
}
