declare module 'stremio-addon-sdk' {
  export interface RequestArgs { type: string; id: string; extra: Record<string, string>; }
  export interface SubtitleResponse { subtitles: Array<{ id: string; url: string; lang: string; label?: string }>; cacheMaxAge?: number; }
  export class addonBuilder {
    constructor(manifest: Record<string, unknown>);
    defineSubtitlesHandler(handler: (args: RequestArgs) => Promise<SubtitleResponse>): void;
    defineCatalogHandler(handler: (args: RequestArgs) => Promise<Record<string, unknown>>): void;
    defineMetaHandler(handler: (args: RequestArgs) => Promise<Record<string, unknown>>): void;
    defineStreamHandler(handler: (args: RequestArgs) => Promise<Record<string, unknown>>): void;
    getInterface(): { manifest: Record<string, unknown>; get(resource: string, type: string, id: string, extra?: Record<string, string>): Promise<Record<string, unknown>> };
  }
}
