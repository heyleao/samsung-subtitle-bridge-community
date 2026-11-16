import { addonBuilder } from 'stremio-addon-sdk';
import { createHmac } from 'node:crypto';
import { Engine } from './engine.js';
import { SubtitleStore } from './store.js';
import { trackTicket } from './identity.js';
import type { AddonStatus, Config } from './types.js';
import { SafeError } from './types.js';

export function createAddon(config: Config, engine = new Engine(config.engineUrl, fetch, config.engineMode), store = new SubtitleStore(config)) {
  const status: AddonStatus = {
    requests: 0, downloads: 0, lastRequest: null,
    http: { manifests: 0, rejectedKeys: 0, rejectedClients: 0, rejectedMethods: 0, headRequests: 0,
      healthChecks: 0, preflightRequests: 0, privateNetworkPreflights: 0, lastPreflightHeaderNames: [],
      tcpConnections: 0, connectionsByClient: {}, lastConnectionClient: null, unknownRoutes: 0, protocolErrors: 0,
      lastClient: null, lastRoute: null, lastSeenAt: null }
  };
  const builder = new addonBuilder({
    id: 'org.covil.embedded.pt', version: '0.3.2', name: 'Samsung Subtitle Bridge',
    description: 'Legendas de texto embarcadas, extraidas por arquivo e idioma. Requer auxiliar configurado.',
    resources: ['subtitles'], types: ['movie', 'series'], catalogs: [],
    behaviorHints: { configurable: false, configurationRequired: false }
  });
  builder.defineSubtitlesHandler(async args => {
    status.requests++;
    const request: NonNullable<AddonStatus['lastRequest']> = { type: args.type, extraKeys: Object.keys(args.extra).sort(), filenameProvided: !!args.extra.filename, outcome: 'matching' };
    if (args.extra.filename) request.filenameFingerprint = createHmac('sha256', config.token).update(args.extra.filename.normalize('NFC')).digest('hex');
    status.lastRequest = request;
    try {
      const file = await engine.resolve(args.extra, { type: args.type, id: args.id });
      const key = store.key(file);
      request.mediaKey = key;
      const tracks = await store.tracks(file);
      const preferred = tracks.find(t => t.lang === 'por' && /Brasil/.test(t.label)) || tracks.find(t => t.lang === 'por');
      // Prewarm only the existing Portuguese preference, never every available language.
      if (preferred) void store.prepare(file, preferred).catch(() => {});
      request.outcome = tracks.length ? 'matched' : 'no_supported_tracks';
      return { subtitles: tracks.flatMap(track => {
        const { key: trackKey, ticket } = trackTicket(file, track, config);
        return [{ id: `embedded-${track.lang}-${trackKey}`, lang: track.lang, label: track.label + ' - Completa',
          url: new URL(`/${config.token}/subtitle/${ticket}/${trackKey}.srt`, config.publicBaseUrl).toString() },
        { id: `preview-${track.lang}-${trackKey}`, lang: track.lang, label: track.label + ' - Previa parcial',
          url: new URL(`/${config.token}/preview/${ticket}/${trackKey}.preview.srt`, config.publicBaseUrl).toString() }];
      }), cacheMaxAge: 0 };
    } catch (error) {
      request.outcome = error instanceof SafeError ? error.code : 'engine_or_matching_failed';
      return { subtitles: [], cacheMaxAge: 0 };
    }
  });
  return { interface: builder.getInterface(), status, engine, store };
}
