import { createServer, type IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { HostedService, NOTICES, type RequestDiagnostics } from './service.js';
import { SafeError } from '../types.js';
import { sendSubtitleResponse } from '../subtitle-response.js';
import { PublicRegistration, registrationPage, registrationScript, registrationPrivacy } from './registration.js';
import { AddonError, addonField, addonFetcher, addonList, addonScript, addonStyle, checkManifests, type AddonJson } from '../stream-addons.js';
import { errorCode } from './state.js';
import { fileKind, requestLog } from './request-log.js';

const manifest = {
  id: 'org.covil.samsung-subtitle-bridge.hosted', version: '0.4.0', name: 'Hospedado - Samsung Subtitle Bridge',
  description: 'Embedded text subtitles for Samsung TVs.',
  resources: ['subtitles'], types: ['movie', 'series'], catalogs: [],
  behaviorHints: { configurable: true, configurationRequired: false },
};
const html = `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Samsung Subtitle Bridge</title><style>body{font:16px system-ui;background:#151819;color:#eee;margin:0}main{max-width:420px;margin:10vh auto;padding:24px}h1{font-size:26px}label{display:block;margin:16px 0}input,button,select{box-sizing:border-box;width:100%;padding:12px;font:inherit;border:1px solid #62676b;border-radius:4px;background:#252a2c;color:#fff}button{background:#168974;cursor:pointer}p{line-height:1.5}a{color:#71d8c3}button:focus-visible{outline:2px solid #fff;outline-offset:3px}.install-notice{position:fixed;z-index:10;left:50%;bottom:16px;transform:translateX(-50%);box-sizing:border-box;width:min(480px,calc(100% - 32px));margin:0;padding:14px 18px;border:1px solid #4bbca6;border-radius:4px;background:#203b35;color:#f0fffb;font-size:14px;line-height:1.4;box-shadow:0 6px 24px #0006}body{padding-bottom:120px}#result{overflow-wrap:anywhere}${addonStyle}</style><main><h1>Samsung Subtitle Bridge</h1><form id="f"><label>Idioma / Language<select id="language"><option value="por">Português</option><option value="eng">English</option><option value="spa">Español</option><option value="jpn">日本語</option><option value="fra">Français</option><option value="deu">Deutsch</option><option value="ita">Italiano</option><option value="all">Todos os idiomas / All languages</option></select></label>${addonField}<label>Código de acesso / Access code<input id="invite" type="password" autocomplete="off" required maxlength="128"></label><button>Instalar no Stremio / Install</button></form><p id="result" role="status"></p><p><a href="https://buymeacoffee.com/hey_leao" rel="noreferrer">Buy me a coffee</a></p></main><script src="/configure.js"></script></html>`;
const script = addonScript + String.raw`let installUrl='',noticeTimer;
function openInstalledApp(){const r=document.getElementById('result');r.hidden=false;r.className='install-notice';r.textContent='Instalação pronta. Abrindo o Stremio… / Installation ready. Opening Stremio…';clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>{r.hidden=true},9000);try{window.location.assign(installUrl)}catch{r.textContent='Instalação pronta. Abertura automática indisponível. / Installation ready. Automatic opening unavailable.'}}
document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();const b=e.target.querySelector('button'),r=document.getElementById('result');if(installUrl){openInstalledApp();return}b.disabled=true;r.hidden=false;r.className='';r.textContent='Preparando / Preparing…';try{

const response=await fetch('/installations',{method:'POST',headers:{'Content-Type':'application/json','X-Install-Key':document.getElementById('invite').value},body:JSON.stringify({languages:[document.getElementById('language').value],addons:readAddons()})});if(!response.ok)throw await installFailure(response);const data=await response.json(),target=new URL(data.installUrl);if(target.protocol!=='stremio:'||!target.hostname||target.username||target.password||target.search||target.hash||!/^\/[a-f0-9]{64}\/manifest[.]json$/.test(target.pathname))throw Error('invalid_install_url');installUrl=target.href;document.getElementById('language').disabled=true;document.getElementById('addons').disabled=true;if(data.credentialsRemoved)document.getElementById('addons-help').textContent='A chave de debrid do endereço não foi guardada. / The debrid key in the address was not stored.';b.className='install-ready';b.textContent='Abrir novamente / Open again';document.getElementById('invite').value='';document.getElementById('invite').disabled=true;openInstalledApp();
}catch(x){r.textContent=x?.help||'Instalação indisponível. Verifique os dados ou tente mais tarde. / Installation unavailable. Check the details or try later.';}finally{b.disabled=false}});`;
async function jsonBody(request: IncomingMessage) {
  let text = '';
  for await (const chunk of request) { text += chunk.toString(); if (Buffer.byteLength(text) > 12288) throw new SafeError('request_budget'); }
  return JSON.parse(text);
}
function sameKey(a: string, b: string) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }
export function hostedHttp(service: HostedService, inviteKey: string, registration?: PublicRegistration, registrationLocked = false, addonJson: AddonJson = addonFetcher()) {
  if (!/^[a-f0-9]{64}$/.test(inviteKey)) throw new SafeError('private_preview_key_required');
  const configuredManifest = registration ? { ...manifest, id: 'org.heyleao.samsung-subtitle-bridge', name: 'Samsung Subtitle Bridge', behaviorHints: { configurable: false, configurationRequired: false } } : manifest;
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
      if (registration && request.method === 'GET' && url.pathname === '/manifest.json') return send(200, { ...configuredManifest, behaviorHints: { configurable: true, configurationRequired: true } });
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
        const { urls, removed } = addonList(body?.addons, service.vault?.allowPrivateConfig);
        if (urls.length && !service.vault) throw new SafeError('unsupported_addons');
        const verify = () => checkManifests(urls, addonJson);
        if (!registration) await verify();
        const { token, installation } = registration ? await registration.install(request, body, verify) : service.state.createInstallation(body.languages, 'external');
        if (urls.length) try { service.state.setAddons(installation.id, service.vault!.seal(installation.id, urls)); } catch (error) { service.state.revoke(token); throw error; }
        const manifestUrl = new URL(`/${token}/manifest.json`, service.config.publicBaseUrl).toString();
        return send(201, { manifestUrl, installUrl: manifestUrl.replace(/^https?:/, 'stremio:'), ...(removed ? { credentialsRemoved: true } : {}) });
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
        const started = performance.now(), diag: RequestDiagnostics = {};
        const id = decodeURIComponent(subtitles[2]!);
        try { return send(200, await service.subtitles(user, { type: subtitles[1]!, id, extra }, match[1]!, diag)); }
        catch (error) { diag.code = errorCode(error); throw error; }
        finally { requestLog({ route: 'subtitles', id, has: { filename: extra.filename !== undefined, size: extra.videoSize !== undefined, hash: extra.videoHash !== undefined }, ext: fileKind(extra.filename), tracks: diag.tracks, gap: diag.gap, ...(diag.hit ? { hit: diag.hit } : {}), search: diag.search, outcome: diag.code ?? 'ok', ms: performance.now() - started }); }
      }
      const notice = match[2]!.match(/^notice\/([a-z_]{1,40})\.srt$/);
      if (notice) {
        const text = NOTICES[notice[1]!];
        if (!text || !Object.hasOwn(NOTICES, notice[1]!)) return send(404, { error: 'not_found' });
        const srt = `1\n00:00:00,500 --> 00:00:12,000\n${text.split(' / ')[0]}\n`;
        await sendSubtitleResponse(request, response, { wait: async () => srt, maxWaitMs: 5000 });
        return;
      }
      const caption = match[2]!.match(/^subtitle\/([a-f0-9]{64})\/([a-f0-9]{64})(\.preview)?\.srt$/);
      if (caption) {
        if (!service.state.permitted(user.id, caption[2]!)) return send(403, { error: 'caption_not_authorized' });
        const started = performance.now();
        let partial = false, code: string | undefined;
        const result = await sendSubtitleResponse(request, response, {
          wait: async () => {
            try { const answer = await service.deliver(user, caption[1]!, caption[2]!); partial = !!answer?.partial; return answer?.text ?? null; }
            catch (error) { code = errorCode(error); throw error; }
          },
          maxWaitMs: 390000,
          onDownload: () => { if (!partial) service.state.record(user.id, 'delivery_complete', performance.now() - started); },
        });
        if (request.method === 'GET' && result !== 'sent') service.state.record(user.id, 'delivery_error', performance.now() - started, { phase: 'deliver', code: result });
        if (request.method === 'GET') requestLog({ route: 'caption', id: service.mediaId(caption[1]!), outcome: result === 'sent' ? (partial ? 'preview' : 'ok') : code ?? result, ms: performance.now() - started });
        return;
      }
      return send(404, { error: 'not_found' });
    } catch (error) {
      const code = error instanceof SafeError ? error.code : 'service_unavailable';
      response.setHeader('retry-after', '30');
      const status = /authorized/.test(code) ? 403 : /invalid|unsupported|required|duplicate|budget|^addon_/.test(code) ? 400 : /queue|rate_limited|capacity|full/.test(code) ? 429 : 503;
      send(status, { error: code, ...(error instanceof AddonError ? { slot: error.slot } : {}) });
    }
  });
  server.maxConnections = 64; server.headersTimeout = 5000; server.requestTimeout = 10000; server.timeout = 390000; server.maxRequestsPerSocket = 100;
  return server;
}
