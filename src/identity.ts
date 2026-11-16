import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Config, MediaFile, SubtitleTrack, TrackTicket } from './types.js';
import { SafeError } from './types.js';

export function trackTicket(file: MediaFile, track: SubtitleTrack, config: Config) {
  const value: TrackTicket = { version: 2, engine: file.engine, index: file.index, size: file.size, track };
  const ticket = Buffer.from(JSON.stringify(value)).toString('base64url');
  const key = createHmac('sha256', config.token).update('text-subtitle-v3\0' + ticket).digest('hex');
  return { key, ticket };
}

export function verifyTicket(key: string, ticket: string, config: Config): TrackTicket {
  if (!/^[a-f0-9]{64}$/.test(key) || !/^[A-Za-z0-9_-]{1,2048}$/.test(ticket)) throw new SafeError('invalid_subtitle_ticket');
  const current = createHmac('sha256', config.token).update('text-subtitle-v3\0' + ticket).digest('hex');
  const previous = createHmac('sha256', config.token).update('text-subtitle-v2\0' + ticket).digest('hex');
  const version = timingSafeEqual(Buffer.from(key), Buffer.from(current)) ? 2 : timingSafeEqual(Buffer.from(key), Buffer.from(previous)) ? 1 : 0;
  if (!version) throw new SafeError('invalid_subtitle_ticket');
  let value: TrackTicket;
  try { value = JSON.parse(Buffer.from(ticket, 'base64url').toString('utf8')) as TrackTicket; }
  catch { throw new SafeError('invalid_subtitle_ticket'); }
  if (!value || typeof value !== 'object') throw new SafeError('invalid_subtitle_ticket');
  const t = value.track;
  if (value.version !== version || !/^[a-f0-9]{40}$/.test(value.engine) || !Number.isSafeInteger(value.index) || value.index < 0 ||
      !Number.isSafeInteger(value.size) || value.size < 1 || !t || !Number.isSafeInteger(t.number) || t.number < 1 ||
      !['S_TEXT/ASS', 'S_TEXT/SSA', 'S_TEXT/UTF8', 'S_TEXT/WEBVTT'].includes(t.codec) || !/^[a-f0-9]{64}$/.test(t.fingerprint) ||
      typeof t.language !== 'string' || t.language.length > 80 || !/^[a-z]{3}$/.test(t.lang) || typeof t.label !== 'string' || t.label.length > 200) throw new SafeError('invalid_subtitle_ticket');
  return value;
}
