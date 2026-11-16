import { createServer, type IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { HostedService } from './service.js';
import { SafeError } from '../types.js';
import { sendSubtitleResponse } from '../subtitle-response.js';
import { PublicRegistration, registrationPage, registrationScript, registrationPrivacy } from './registration.js';

const manifest = {
  id: 'org.covil.samsung-subtitle-bridge.hosted', version: '0.4.0-rc.2', name: 'Hospedado - Samsung Subtitle Bridge',
  description: 'Embedded text subtitles for Samsung TVs. No TV IP or paid debrid required.',
  resources: ['subtitles'], types: ['movie', 'series'], catalogs: [],
  behaviorHints: { configurable: true, configurationRequired: false },
};
const html = `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Samsung Subtitle Bridge</title><style>body{font:16px system-ui;background:#151819;color:#eee;margin:0}main{max-width:420px;margin:10vh auto;padding:24px}h1{font-size:26px}label{display:block;margin:16px 0}input,button,select{box-sizing:border-box;width:100%;padding:12px;font:inherit;border:1px solid #62676b;border-radius:4px;background:#252a2c;color:#fff}button{background:#168974;cursor:pointer}p{line-height:1.5}a{color:#71d8c3}#result{overflow-wrap:anywhere}</style><main><h1>Samsung Subtitle Bridge</h1><form id="f"><label>Idioma / Language<select id="language"><option value="por">Português</option><option value="eng">English</option><option value="spa">Español</option><option value="jpn">日本語</option><option value="fra">Français</option><option value="deu">Deutsch</option><option value="ita">Italiano</option></select></label><label>Código de acesso / Access code<input id="invite" type="password" autocomplete="off" required maxlength="128"></label><button>Instalar no Stremio / Install</button></form><p id="result" role="status"></p><p><a href="https://buymeacoffee.com/hey_leao" rel="noreferrer">Buy me a coffee</a></p></main><script src="/configure.js"></script></html>`;
const script = `document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();const b=e.target.querySelector('button'),r=document.getElementById('result');b.disabled=true;r.textContent='Preparando / Preparing…';try{const response=await fetch('/installations',{method:'POST',headers:{'Content-Type':'application/json','X-Install-Key':document.getElementById('invite').value},body:JSON.stringify({languages:[document.getElementById('language').value]})});if(!response.ok)throw Error();const data=await response.json();r.textContent='';const a=document.createElement('a');a.href=data.installUrl;a.textContent='Abrir Stremio / Open Stremio';r.append(a);document.getElementById('invite').value='';}catch{r.textContent='Não foi possível instalar. Confira o código ou tente mais tarde. / Installation unavailable. Check the code or try later.';}finally{b.disabled=false;}});`;
async function jsonBody(request: IncomingMessage) {
  let text = '';
  for await (const chunk of request) { text += chunk.toString(); if (Buffer.byteLength(text) > 4096) throw new SafeError('request_budget'); }
  return JSON.parse(text);
}
function sameKey(a: string, b: string) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }
export function hostedHttp(service: HostedService, inviteKey: string, registration?: PublicRegistration, registrationLocked = false) {
  if (!/^[a-f0-9]{64}$/.test(inviteKey)) throw new SafeError('private_preview_key_required');
  const configuredManifest = registration ? { ...manifest, id: 'org.heyleao.samsung-subtitle-bridge', version: '0.4.0-beta.1', name: 'Samsung Subtitle Bridge', behaviorHints: { configurable: false, configurationRequired: false } } : manifest;
  const server = createServer(async (request, response) => {
    response.setHeader('cache-control', 'no-store, no-transform');
    response.setHeader('access-control-allow-origin', '*');
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('referrer-policy', 'no-referrer');
    const send = (status: number, value: unknown) => { if (response.destroyed) return; response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); response.end(JSON.stringify(value)); };
    try {
      // No forwarded header can bypass the network boundary. Public ingress is a separate deployment gate.
      if (!service.config.allowedClients.includes(request.socket.remoteAddress?.replace(/^::ffff:/, '') || '')) return send(403, { error: 'client_not_allowed' });
      const url = new URL(request.url || '/', 'http://localhost');
      if (request.method === 'OPTIONS') { response.writeHead(204, { 'access-control-allow-methods': 'GET,HEAD,POST,OPTIONS', 'access-control-allow-headers': 'content-type,x-install-key' }); return response.end(); }
      if (request.method === 'GET' && url.pathname === '/health.json') return send(200, { ready: true, mode: 'hosted-preview', ...service.status() });
      if (registration && request.method === 'GET' && url.pathname === '/manifest.json') return send(200, { ...configuredManifest, resources: [], behaviorHints: { configurable: true, configurationRequired: true } });
      if (registration && request.method === 'GET' && url.pathname === '/privacy') return send(200, registrationPrivacy);
      if (registration && request.method === 'GET' && url.pathname === '/') { response.writeHead(302, { location: '/configure' }); return response.end(); }
      if (request.method === 'GET' && ['/configure', '/configure.js'].includes(url.pathname)) {
        if (registrationLocked) return send(503, { error: 'registration_unavailable' });
        response.setHeader('content-security-policy', registration ? "default-src 'none'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; img-src https://cdn.buymeacoffee.com; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" : "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
        response.writeHead(200, { 'content-type': url.pathname.endsWith('.js') ? 'application/javascript' : 'text/html; charset=utf-8' });
        return response.end(registration ? (url.pathname.endsWith('.js') ? registrationScript : registrationPage(registration.config.siteKey)) : (url.pathname.endsWith('.js') ? script : html));
      }
      if (request.method === 'POST' && url.pathname === '/installations') {
        if (registrationLocked) return send(503, { error: 'registration_unavailable' });
        if (!registration && !sameKey(String(request.headers['x-install-key'] || ''), inviteKey)) return send(403, { error: 'invalid_installation_key' });
        const body = await jsonBody(request);
        const { token } = registration ? await registration.install(request, body) : service.state.createInstallation(body.languages, 'external');
        const manifestUrl = new URL(`/${token}/manifest.json`, service.config.publicBaseUrl).toString();
        return send(201, { manifestUrl, installUrl: manifestUrl.replace(/^https?:/, 'stremio:') });
      }
      const match = url.pathname.match(/^\/([a-f0-9]{64})\/(.*)$/);
      if (!match) return send(404, { error: 'not_found' });
      const user = service.state.authenticate(match[1]!);
      if (!user) return send(403, { error: 'invalid_installation' });
      service.state.consume(user.id, 'http', 60, 60000);
      if (!['GET', 'HEAD'].includes(request.method || '')) return send(405, { error: 'method_not_allowed' });
      if (match[2] === 'manifest.json') return send(200, configuredManifest);
      const subtitles = match[2]!.match(/^subtitles\/(movie|series)\/([^/]+)\/(.{1,4096})\.json$/);
      if (subtitles) {
        if (request.method === 'HEAD') return send(200, { subtitles: [], cacheMaxAge: 0 });
        const params = new URLSearchParams(subtitles[3]);
        if ([...params.keys()].some(k => !['filename', 'videoSize', 'videoHash'].includes(k))) throw new SafeError('unsupported_extra');
        const extra: Record<string, string> = {};
        for (const [k, v] of params) { if (k in extra) throw new SafeError('duplicate_extra'); extra[k] = v; }
        return send(200, await service.subtitles(user, { type: subtitles[1]!, id: decodeURIComponent(subtitles[2]!), extra }, match[1]!));
      }
      const caption = match[2]!.match(/^subtitle\/([a-f0-9]{64})\/([a-f0-9]{64})(\.preview)?\.srt$/);
      if (caption) {
        if (!service.state.permitted(user.id, caption[2]!)) return send(403, { error: 'caption_not_authorized' });
        const started = performance.now();
        const result = await sendSubtitleResponse(request, response, {
          wait: () => service.caption(user, caption[1]!, caption[2]!, !!caption[3]), maxWaitMs: 390000,
          onDownload: () => service.state.record(user.id, caption[3] ? 'delivery_preview' : 'delivery_complete', performance.now() - started),
        });
        if (request.method === 'GET' && result !== 'sent') service.state.record(user.id, 'delivery_error', performance.now() - started);
        return;
      }
      return send(404, { error: 'not_found' });
    } catch (error) {
      const code = error instanceof SafeError ? error.code : 'service_unavailable';
      response.setHeader('retry-after', '30');
      const status = /authorized/.test(code) ? 403 : /invalid|unsupported|required|duplicate|budget/.test(code) ? 400 : /queue|rate_limited|capacity|full/.test(code) ? 429 : 503;
      send(status, { error: code });
    }
  });
  server.maxConnections = 64; server.headersTimeout = 5000; server.requestTimeout = 10000; server.timeout = 390000; server.maxRequestsPerSocket = 100;
  return server;
}
