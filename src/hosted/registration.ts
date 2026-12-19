import { createHash, createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { boundedBody } from '../engine.js';
import { SafeError } from '../types.js';
import { addonField, addonScript, addonStyle } from '../stream-addons.js';
import type { HostedState } from './state.js';

export type RegistrationConfig = { enabled: boolean; siteKey: string; secretKey: string; maxInstallations: number };
export class PublicRegistration {
  readonly origin: string;
  private readonly hostname: string;
  constructor(readonly config: RegistrationConfig, baseUrl: string, private readonly pepper: string, private readonly state: HostedState, private readonly fetcher: typeof fetch = fetch) {
    const url = new URL(baseUrl);
    if (config.enabled !== true || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
        !/^[A-Za-z0-9_-]{10,100}$/.test(config.siteKey) || !/^[A-Za-z0-9_-]{20,200}$/.test(config.secretKey) || /^[123]x0/.test(config.siteKey) || /^[123]x0/.test(config.secretKey) || !/^[a-f0-9]{64}$/.test(pepper) ||
        !Number.isInteger(config.maxInstallations) || config.maxInstallations < 1 || config.maxInstallations > 50) throw new SafeError('invalid_public_registration_config');
    this.origin = url.origin; this.hostname = url.hostname;
  }
  /** verify: checks that need the network, run only after the challenge passed. */
  async install(request: Pick<IncomingMessage, 'headers'>, body: unknown, verify?: () => Promise<void>) {
    // Only instantiate behind an ingress that overwrites this header and passes the socket allowlist.
    const ip = request.headers['cf-connecting-ip'];
    if (request.headers.origin !== this.origin || typeof ip !== 'string' || !isIP(ip)) throw new SafeError('invalid_registration');
    const value = body as { languages?: unknown; challenge?: unknown } | null;
    if (!value || !Array.isArray(value.languages) || !value.languages.length || value.languages.length > 8 || value.languages.some(x => typeof x !== 'string' || !/^[a-z]{3}$/.test(x)) ||
        typeof value.challenge !== 'string' || value.challenge.length < 1 || value.challenge.length > 2048) throw new SafeError('invalid_registration');
    const fingerprint = createHmac('sha256', this.pepper).update('signup\0' + ip.toLowerCase()).digest('hex');
    this.state.signupAttempt(fingerprint);
    try {
      const response = await this.fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ secret: this.config.secretKey, response: value.challenge }),
      });
      if (!response.ok) { await response.body?.cancel(); throw new SafeError('registration_unavailable'); }
      const verification = JSON.parse(Buffer.from(await boundedBody(response, 8192)).toString('utf8'));
      const age = Date.now() - Date.parse(verification.challenge_ts);
      if (verification.success !== true || verification.hostname !== this.hostname || verification.action !== 'register' || !Number.isFinite(age) || age < -10000 || age > 300000) throw new SafeError('invalid_registration');
    } catch (error) { if (error instanceof SafeError) throw error; throw new SafeError('registration_unavailable'); }
    // Siteverify replay protection is eventually consistent; the local claim is synchronous and persistent.
    this.state.claimChallenge(createHash('sha256').update(value.challenge).digest('hex'));
    await verify?.();
    return this.state.createInstallation(value.languages as string[], 'external', this.config.maxInstallations);
  }
}

export function registrationPage(siteKey: string) {
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Samsung Subtitle Bridge</title><style>body{font:16px system-ui;background:#151819;color:#eee;margin:0}main{max-width:440px;margin:8vh auto;padding:24px}h1{font-size:26px}label{display:block;margin:20px 0}select,button{box-sizing:border-box;width:100%;padding:12px;font:inherit;border:1px solid #62676b;border-radius:4px;background:#252a2c;color:#fff}button{background:#168974;cursor:pointer}p{line-height:1.5}a{color:#71d8c3}button:focus-visible{outline:2px solid #fff;outline-offset:3px}.install-notice{position:fixed;z-index:10;left:50%;bottom:16px;transform:translateX(-50%);box-sizing:border-box;width:min(480px,calc(100% - 32px));margin:0;padding:14px 18px;border:1px solid #4bbca6;border-radius:4px;background:#203b35;color:#f0fffb;font-size:14px;line-height:1.4;box-shadow:0 6px 24px #0006}body{padding-bottom:120px}#result{overflow-wrap:anywhere}.cf-turnstile{margin:20px 0}${addonStyle}</style><main><h1>Samsung Subtitle Bridge</h1><p>Beta</p><form id="f"><label>Idioma / Language<select id="language"><option value="por">Português</option><option value="eng">English</option><option value="spa">Español</option><option value="jpn">日本語</option><option value="fra">Français</option><option value="deu">Deutsch</option><option value="ita">Italiano</option><option value="all">Todos os idiomas / All languages</option></select></label>${addonField}<div class="cf-turnstile" data-sitekey="${siteKey}" data-action="register" data-size="flexible"></div><button>Instalar no Stremio / Install</button></form><p id="result" role="status"></p><p>Sua chave é privada. / Keep your installation key private.</p><p><a href="/privacy">Privacidade / Privacy</a></p><a href="https://buymeacoffee.com/hey_leao" rel="noreferrer"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" width="240" alt="Buy me a coffee"></a></main><script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script><script src="/configure.js"></script></html>`;
}
export const registrationScript = addonScript + String.raw`let installUrl='',noticeTimer;
function openInstalledApp(){const r=document.getElementById('result');r.hidden=false;r.className='install-notice';r.textContent='Instalação pronta. Abrindo o Stremio… / Installation ready. Opening Stremio…';clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>{r.hidden=true},9000);try{window.location.assign(installUrl)}catch{r.textContent='Instalação pronta. Abertura automática indisponível. / Installation ready. Automatic opening unavailable.'}}
document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();const b=e.target.querySelector('button'),r=document.getElementById('result');if(installUrl){openInstalledApp();return}b.disabled=true;r.hidden=false;r.className='';r.textContent='Preparando / Preparing…';try{
const challenge=e.target.querySelector('[name="cf-turnstile-response"]')?.value;if(!challenge)throw Error('verify');
const response=await fetch('/installations',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({languages:[document.getElementById('language').value],challenge,addons:readAddons()})});if(!response.ok)throw await installFailure(response);const data=await response.json(),target=new URL(data.installUrl);if(target.protocol!=='stremio:'||!target.hostname||target.username||target.password||target.search||target.hash||!/^\/[a-f0-9]{64}\/manifest[.]json$/.test(target.pathname))throw Error('invalid_install_url');installUrl=target.href;document.getElementById('language').disabled=true;document.getElementById('addons').disabled=true;if(data.credentialsRemoved)document.getElementById('addons-help').textContent='A chave de debrid do endereço não foi guardada. / The debrid key in the address was not stored.';b.className='install-ready';b.textContent='Abrir novamente / Open again';openInstalledApp();
}catch(x){r.textContent=x?.help||'Instalação indisponível. Verifique os dados ou tente mais tarde. / Installation unavailable. Check the details or try later.';window.turnstile?.reset();}finally{b.disabled=false}});`;
export const registrationPrivacy = { service: 'Samsung Subtitle Bridge beta', data: ['Random installation identity, hashed access key and preferred languages', 'Temporary matching subtitle cache and grants', 'Stream addon addresses you add, encrypted, without recognised debrid keys', 'Daily aggregate measurements retained for 14 days', 'Keyed signup-network fingerprints retained at most 25 hours; challenge hashes up to 10 minutes'], sharing: ['Cloudflare Turnstile validates signup challenges', 'Stream addons you add, or the default one, and torrent peers see the server media lookup, not your Stremio credentials'], account: 'No Stremio password or account token is requested. Installation URLs are bearer secrets. Do not share them.', measurements: 'No media names, client IP logs or private URLs in usage aggregates. An installation is not a unique person.', deletion: 'Contact the operator privately to revoke an installation; do not post its key in GitHub issues.' };
