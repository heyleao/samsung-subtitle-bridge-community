import { subtitleLanguage } from './languages.js';
import type { MediaFile } from './types.js';

export const MAX_SIDECAR_BYTES = 4 * 1024 * 1024;
export interface TorrentTextFile {
  engine: string; index: number; filename: string; path: string; size: number;
  format: 'srt' | 'ass'; language: string; lang: string;
}

function safePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 1024 || /[\x00-\x1f\x7f\\]/.test(value) || value.startsWith('/') || /^[a-z]:/i.test(value)) return;
  const path = value.normalize('NFC');
  if (path.split('/').some(part => !part || part === '.' || part === '..')) return;
  return path;
}

function languageTag(value: string): string | undefined {
  const named: Record<string, string> = { english: 'eng', spanish: 'spa', portuguese: 'por', 'portuguese (brazil)': 'pt-br', ptbr: 'pt-br', pob: 'pt-br' };
  const tag = named[value.toLowerCase()] || value.replaceAll('_', '-').toLowerCase();
  if (!/^[a-z]{2,3}(?:-(?:[a-z]{2}|\d{3}))?$/.test(tag) || subtitleLanguage(tag).code === 'und') return;
  return tag;
}

/** Metadata only. Exact episode stem, scoped directory, explicit language, no URL access. */
export function sameTorrentTextFiles(data: unknown, media: MediaFile): TorrentTextFile[] {
  if (!data || typeof data !== 'object' || !/^[a-f0-9]{40}$/.test(media.engine)) return [];
  const entry = (data as Record<string, { files?: unknown }>)[media.engine];
  if (!entry || !Array.isArray(entry.files) || entry.files.length > 10000) return [];
  const video = entry.files[media.index];
  if (!video || video.name !== media.filename || video.length !== media.size) return [];
  const videoPath = safePath(video.path ?? video.name);
  if (!videoPath || !/\.mkv$/i.test(videoPath)) return [];
  if (video.path === undefined && entry.files.filter(f => f?.name === video.name).length !== 1) return [];
  const split = videoPath.lastIndexOf('/'), directory = split < 0 ? '' : videoPath.slice(0, split), stem = videoPath.slice(split + 1, -4);
  const prefix = directory ? directory + '/' : '';
  const matches: TorrentTextFile[] = [];
  for (const [index, file] of entry.files.entries()) {
    if (index > 4095 || index === media.index || !file || typeof file.name !== 'string' || file.name.length > 1024 ||
        !Number.isSafeInteger(file.length) || file.length < 1 || file.length > MAX_SIDECAR_BYTES || !Number.isSafeInteger(file.offset) || file.offset < 0) continue;
    const path = safePath(file.path ?? file.name), extension = path?.match(/\.(srt|ass)$/i);
    if (!path || !extension) continue;
    const at = path.lastIndexOf('/'), parent = at < 0 ? '' : path.slice(0, at), basename = path.slice(at + 1, -extension[0].length);
    let suffix: string | undefined;
    const relativeParent = parent.startsWith(prefix) ? parent.slice(prefix.length) : undefined;
    if (parent === directory || relativeParent !== undefined && /^(?:subs|subtitles)$/i.test(relativeParent)) {
      if (basename.startsWith(stem + '.')) suffix = basename.slice(stem.length + 1);
    } else if (relativeParent !== undefined) {
      const separator = relativeParent.indexOf('/');
      if (separator > 0 && /^(?:subs|subtitles)$/i.test(relativeParent.slice(0, separator)) && relativeParent.slice(separator + 1) === stem) suffix = basename;
    }
    const language = suffix ? languageTag(suffix) : undefined;
    if (!language) continue;
    matches.push({ engine: media.engine, index, filename: file.name, path, size: file.length, format: extension[1]!.toLowerCase() as 'srt' | 'ass', language, lang: subtitleLanguage(language).code });
    if (matches.length > 32) return [];
  }
  return matches;
}

export function preferredTextFile(files: TorrentTextFile[], lang: string, language: string, trackName = ''): TorrentTextFile | undefined {
  if (/(?:^|[\s._-])(?:forced|signs?|songs?|sdh|cc|commentary)(?:$|[\s._-])/i.test(trackName)) return;
  const requested = languageTag(language), region = /(?:brazil|brasil)/i.test(trackName) ? 'br' : requested?.split('-')[1];
  const matches = files.filter(f => f.lang === lang && (!region || f.language.split('-')[1] === region));
  const srt = matches.filter(f => f.format === 'srt');
  if (srt.length) return srt.length === 1 ? srt[0] : undefined;
  const ass = matches.filter(f => f.format === 'ass');
  return ass.length === 1 ? ass[0] : undefined;
}

export function decodeSidecar(bytes: Uint8Array): Uint8Array {
  let encoding = 'utf-8', offset = 0;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) { encoding = 'utf-16le'; offset = 2; }
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) { encoding = 'utf-16be'; offset = 2; }
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(offset));
  if (text.includes('\0')) throw new Error('unsupported_sidecar_encoding');
  return new TextEncoder().encode(text);
}
