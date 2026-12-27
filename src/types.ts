export interface MediaFile {
  engine: string;
  index: number;
  filename: string;
  size: number;
  selected: boolean;
  paused?: boolean;
}
export interface SubtitleExtra {
  filename?: string;
  videoSize?: string;
  videoHash?: string;
}
export interface SubtitleTrack {
  number: number;
  codec: string;
  language: string;
  lang: string;
  label: string;
  fingerprint: string;
}
export interface TrackTicket {
  version: 1 | 2;
  engine: string;
  index: number;
  size: number;
  track: SubtitleTrack;
}
export interface Config {
  engineUrl: string;
  engineMode?: 'stremio' | 'torrent';
  publicBaseUrl: string;
  bindHost: string;
  port: number;
  allowedClients: string[];
  token: string;
  cacheDirectory: string;
  ffmpegPath: string;
  supportUrl?: string;
  subtitleReaders?: number;
  /** Header and index reads while listing a torrent's tracks: a mute swarm fails within attempts x timeout. */
  discoveryRead?: { attempts: number; timeoutMs: number };
  /** New searches an hour per installation (hosted service); default SEARCHES_PER_HOUR. */
  searchesPerHour?: number;
}
export class SafeError extends Error {
  constructor(public readonly code: string) { super(code); }
}

export interface AddonStatus {
  requests: number;
  downloads: number;
  lastRequest: null | { type: string; extraKeys: string[]; filenameProvided: boolean; outcome: string; filenameFingerprint?: string; mediaKey?: string };
  http: {
    manifests: number;
    rejectedKeys: number;
    rejectedClients: number;
    rejectedMethods: number;
    headRequests: number;
    healthChecks: number;
    preflightRequests: number;
    privateNetworkPreflights: number;
    lastPreflightHeaderNames: string[];
    tcpConnections: number;
    connectionsByClient: Record<string, number>;
    lastConnectionClient: string | null;
    unknownRoutes: number;
    protocolErrors: number;
    lastClient: string | null;
    lastRoute: string | null;
    lastSeenAt: string | null;
  };
}
