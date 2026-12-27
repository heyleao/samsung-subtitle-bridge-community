import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { RangeReader, parseSegment, parseTracks, parseCues, parseElementHeader, readTargetedBlocks, assembleSubtitle, getSubtitleFormat } from '@covil/mkv-core';
import { Engine, createRangeFetch, mediaUrl } from './engine.js';
import { DISCOVERY_READ } from './config.js';
import { SubtitleCheckpoint } from './checkpoint.js';
import { subtitleLanguage, nameLanguage, partialTrack } from './languages.js';
import { cleanSrt, playableSrt } from './srt.js';
import { decodeSidecar, preferredTextFile } from './sidecars.js';
import { captionReadPlan } from './caption-plan.js';
import { verifiedClusterHeaders } from './cluster-headers.js';
import type { Config, MediaFile, SubtitleTrack } from './types.js';
import { SafeError } from './types.js';

/** Indexed caption blocks per track; long series episodes with signs/karaoke exceed 3000. */
export const MAX_INDEXED_CUES = 6000;
/** Text tracks read from one MKV. Multi-language releases carry 40+; the listing is bounded separately. */
export const MAX_TEXT_TRACKS = 128;
/** Times one caption group may time out and go back to the queue before the extraction fails. */
export const MAX_GROUP_REQUEUES = 4;

export type TrackHint = { lang?: string; partial?: boolean };
export type DiscoveredTrack = SubtitleTrack & { hint?: TrackHint };
/**
 * Why a file lists nothing: no subtitle track at all, only image subtitles (PGS, VobSub, DVB),
 * or text tracks without the index needed to read them directly.
 */
export type EmptyReason = 'no_subtitles' | 'image_only' | 'unindexed';
export type Discovery = DiscoveredTrack[] & { empty?: EmptyReason };

type ExtractionResult = { text: string; track: { number: number; language: string }; reads: { bytes: number; requests: number }; elapsedMs: number; resumedEntries: number; requeued?: number; cues: number; checkpointKey?: string; source?: 'sidecar' | 'mkv'; sidecarFallback?: boolean };

export async function convertToSrt(data: Uint8Array, format: string, ffmpegPath: string): Promise<string> {
  if (!['ass', 'ssa', 'srt', 'vtt'].includes(format) || data.length > 4 * 1024 * 1024) throw new SafeError('invalid_subtitle_input');
  const inputFormat = format === 'ssa' ? 'ass' : format === 'vtt' ? 'webvtt' : format;
  return new Promise((resolve, reject) => {
    const process = execFile(ffmpegPath, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'pipe', '-f', inputFormat, '-i', 'pipe:0', '-map', '0:s:0', '-f', 'srt', 'pipe:1'], { timeout: 15000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      if (error) return reject(new SafeError('subtitle_conversion_failed'));
      if (!stdout.includes(' --> ') || Buffer.byteLength(stdout) > 4 * 1024 * 1024) return reject(new SafeError('empty_subtitle_result'));
      resolve(cleanSrt(stdout));
    });
    process.stdin?.on('error', () => {});
    process.stdin?.end(data);
  });
}

/**
 * A slow swarm makes parallel ranges compete for the same little bandwidth until each one
 * times out. A timed-out group goes back to the end of the queue and the number of
 * concurrent readers halves (never below 2); a group failing more than
 * MAX_GROUP_REQUEUES times, or any other error, still aborts the extraction.
 */
export function slowSwarmPolicy(readers: number, jobs: number[][], signal: AbortSignal) {
  const attempts = new Map<number[], number>();
  const policy = {
    allowed: readers, requeued: 0,
    requeue(group: number[], error: unknown): boolean {
      if (signal.aborted || !(error instanceof SafeError) || !['range_upstream_unavailable', 'truncated_partial_response'].includes(error.code)) return false;
      const failures = (attempts.get(group) || 0) + 1;
      if (failures > MAX_GROUP_REQUEUES) return false;
      attempts.set(group, failures); jobs.push(group);
      policy.allowed = Math.max(Math.min(2, readers), Math.floor(policy.allowed / 2));
      policy.requeued++;
      return true;
    },
  };
  return policy;
}

async function openIndex(file: MediaFile, config: Config, signal: AbortSignal, policy: { attempts: number; timeoutMs: number } = { attempts: 3, timeoutMs: 20000 }) {
  const url = mediaUrl(config.engineUrl, file);
  const range = createRangeFetch(url, signal, fetch, file.size, config.engineMode === 'torrent' ? policy : {});
  const reader = new RangeReader(url, { allowFullDownload: false, fetch: range.fetch, readAheadSize: 4096 });
  await reader.init();
  if (reader.size !== file.size) throw new SafeError('media_size_changed');
  const segment = await parseSegment(reader);
  const trackEntry = segment.seekEntries.find(e => e.id === 0x1654ae6b);
  const cueEntry = segment.seekEntries.find(e => e.id === 0x1c53bb6b);
  if (!trackEntry) throw new SafeError('indexed_subtitles_required');
  const subtitleTracks = await parseTracks(reader, segment.segmentDataOffset, trackEntry.position);
  const tracks = subtitleTracks.filter(t => ['S_TEXT/ASS', 'S_TEXT/SSA', 'S_TEXT/UTF8', 'S_TEXT/WEBVTT'].includes(t.codecId));
  if (tracks.length > MAX_TEXT_TRACKS || new Set(tracks.map(t => t.trackNumber)).size !== tracks.length) throw new SafeError('subtitle_track_budget');
  // Nothing to extract: the index near the end of the file is not read, so no more pieces are fetched.
  if (!tracks.length) return { url, range, reader, segment, tracks, allCues: [], descriptors: [] as DiscoveredTrack[], empty: (subtitleTracks.length ? 'image_only' : 'no_subtitles') as EmptyReason };
  if (!cueEntry) throw new SafeError('indexed_subtitles_required');
  const allCues = await parseCues(reader, segment.segmentDataOffset, cueEntry.position);
  const descriptors: DiscoveredTrack[] = [];
  for (const track of tracks) {
    if (!Number.isSafeInteger(track.trackNumber) || track.trackNumber < 1 || (track.language?.length || 0) > 80) continue;
    const entries = allCues.filter(c => c.track === track.trackNumber);
    if (!entries.length || entries.length > MAX_INDEXED_CUES || entries.some(c => c.relativePosition === undefined)) continue;
    const language = subtitleLanguage(track.language);
    const brazil = language.code === 'por' && /brazil|brasil|pt.?br/i.test(track.trackName || '');
    descriptors.push({ number: track.trackNumber, codec: track.codecId, language: track.language || 'und', lang: language.code,
      label: `${brazil ? 'Portugues (Brasil)' : language.label} - embarcada #${track.trackNumber}`,
      fingerprint: createHash('sha256').update(track.codecPrivate || new Uint8Array())
        .update(JSON.stringify([track.codecId, track.language, segment.info.timestampScale, entries])).digest('hex'),
      // Display-only hints; the caption identity (ticket) never includes them.
      hint: { ...(language.code === 'und' && nameLanguage(track.trackName) ? { lang: nameLanguage(track.trackName) } : {}), ...(partialTrack(track.trackName) ? { partial: true } : {}) } });
  }
  return { url, range, reader, segment, tracks, allCues, descriptors, empty: (descriptors.length ? undefined : 'unindexed') as EmptyReason | undefined };
}

export async function discoverTracks(file: MediaFile, config: Config): Promise<Discovery> {
  // Listing stops early on a mute swarm; extraction keeps the longer policy, its blocks are spread over the file.
  const result = await openIndex(file, config, AbortSignal.timeout(config.engineMode === 'torrent' ? 90000 : 20000), config.discoveryRead ?? DISCOVERY_READ);
  return result.empty ? Object.assign([] as DiscoveredTrack[], { empty: result.empty }) : result.descriptors;
}

export async function extractPortuguese(file: MediaFile, config: Config, progress?: (completed: number, total: number) => void) {
  return extractTrack(file, config, undefined, progress);
}

export async function extractTrack(file: MediaFile, config: Config, expected?: SubtitleTrack, progress?: (completed: number, total: number) => void, preview?: (text: string) => Promise<void>, stop?: AbortSignal): Promise<ExtractionResult> {
  const started = performance.now();
  const url = mediaUrl(config.engineUrl, file);
  const cancellation = new AbortController();
  const signal = AbortSignal.any([AbortSignal.timeout(300000), cancellation.signal, ...(stop ? [stop] : [])]);
  try {
  const { range, reader, segment, tracks: allTracks, allCues, descriptors } = await openIndex(file, config, signal);
  const tracks = expected ? allTracks : allTracks.filter(t => subtitleLanguage(t.language).code === 'por');
  const track = expected ? tracks.find(t => t.trackNumber === expected.number) : tracks.find(t => /brazil|brasil|pt.?br/i.test(t.trackName || '') || /-br$/i.test(t.language || '')) || tracks[0];
  if (!track) throw new SafeError(expected ? 'subtitle_track_absent' : 'portuguese_track_absent');
  if (expected && !descriptors.some(d => d.number === expected.number && d.codec === expected.codec && d.fingerprint === expected.fingerprint && d.language === expected.language)) throw new SafeError('subtitle_identity_changed');
  const entries = allCues.filter(c => c.track === track.trackNumber);
  if (entries.some((entry, index) => index > 0 && entry.time < entries[index - 1]!.time)) throw new SafeError('subtitle_index_order');
  if (!entries.length || entries.some(c => c.relativePosition === undefined)) throw new SafeError('direct_subtitle_index_required');
  if (entries.length > MAX_INDEXED_CUES) throw new SafeError('subtitle_index_budget');
  let sidecarFallback = false;
  // Only one unambiguous embedded track may use the corresponding full sidecar.
  // Other languages and forced/sign-only variants retain their original MKV path.
  const language = subtitleLanguage(track.language).code;
  if (allTracks.filter(t => subtitleLanguage(t.language).code === language).length === 1) {
    let sidecar;
    try { sidecar = preferredTextFile(await new Engine(config.engineUrl).textFiles(file), language, track.language || 'und', track.trackName); } catch { /* Optional metadata lookup must not break the original path. */ }
    if (sidecar) {
      const url = mediaUrl(config.engineUrl, sidecar);
      const externalRange = createRangeFetch(url, signal, fetch, sidecar.size, { timeoutMs: 15000 });
      try {
        const response = await externalRange.fetch(url, { headers: { Range: `bytes=0-${sidecar.size - 1}` } });
        const bytes = new Uint8Array(await response.arrayBuffer());
        const text = playableSrt(await convertToSrt(decodeSidecar(bytes), sidecar.format, config.ffmpegPath));
        return { text, track: { number: track.trackNumber, language: track.language || 'und' }, reads: { bytes: range.stats.bytes + externalRange.stats.bytes, requests: range.stats.requests + externalRange.stats.requests }, elapsedMs: Math.round(performance.now() - started), resumedEntries: 0, cues: (text.match(/ --> /g) || []).length, source: 'sidecar' };
      } catch (error) {
        signal.throwIfAborted(); sidecarFallback = true;
      } finally {
        // Failed fast-path attempts still count against the original job budget.
        range.stats.bytes += externalRange.stats.bytes; range.stats.requests += externalRange.stats.requests;
      }
    }
  }
  const fingerprint = createHash('sha256').update(track.codecPrivate || new Uint8Array()).update(JSON.stringify(entries)).digest('hex');
  const identity = JSON.stringify([config.engineUrl, file.engine, file.index, file.size, track.trackNumber, track.codecId, fingerprint]);
  const checkpoint = await SubtitleCheckpoint.load(config, identity, entries.length, track.trackNumber);
  const resumedEntries = checkpoint.completed;
  const pending = entries.map((_, index) => index).filter(index => !checkpoint.get(index));
  const jobs = captionReadPlan(entries, pending);
  const numbers = new Set([track.trackNumber]);
  const previewSteps = [24, 80, 200];
  let previewStep = 0;
  let previewWriting: Promise<void> = Promise.resolve();
  function updatePreview() {
    if (!preview || previewStep >= previewSteps.length) return;
    const blocks = checkpoint.prefixBlocks();
    if (blocks.length < previewSteps[previewStep]! || checkpoint.completed === entries.length) return;
    previewStep++;
    // At most three conversions, never expose noncontiguous or unparsed blocks.
    previewWriting = previewWriting.then(async () => {
      await preview(await convertToSrt(assembleSubtitle(track!, blocks), getSubtitleFormat(track!.codecId), config.ffmpegPath));
    }).catch(() => {});
  }
  let next = 0, completed = checkpoint.completed;
  let firstError: unknown;
  const clusterHeaders = new Map<number, Promise<number>>();
  const headerIdentity = createHash('sha256').update(JSON.stringify([
    config.engineUrl, file.engine, file.index, file.size, segment.segmentDataOffset,
    segment.info.timestampScale, descriptors.map(track => [track.number, track.fingerprint]),
  ])).digest('hex');
  const headerReader = reader.fork(0);
  progress?.(completed, entries.length);
  const maxReaders = 12;
  const readers = config.subtitleReaders ?? maxReaders;
  if (!Number.isInteger(readers) || readers < 1 || readers > maxReaders) throw new SafeError('invalid_reader_limit');
  const slow = slowSwarmPolicy(readers, jobs, signal);
  async function worker(index: number) {
    try {
    // RangeReader has one mutable read-ahead window; large files need one per worker.
    const workerReader = index === 0 || reader.size <= 256 * 1024 ? reader : reader.fork(4096);
    while (next < jobs.length && index < slow.allowed) {
      signal.throwIfAborted();
      const group = jobs[next++]!;
      try {
      const ordinal = group[0]!;
      const entry = entries[ordinal]!;
      let header = clusterHeaders.get(entry.clusterPosition);
      const verifiedWidth = verifiedClusterHeaders.get(headerIdentity, entry.clusterPosition);
      if (!header && verifiedWidth !== undefined) { header = Promise.resolve(verifiedWidth); clusterHeaders.set(entry.clusterPosition, header); }
      if (!header) {
        const clusterStart = segment.segmentDataOffset + entry.clusterPosition;
        const bytes = entry.relativePosition! <= 16 * 1024
          ? workerReader.read(clusterStart, entry.relativePosition! + 12 + 4096)
          : headerReader.read(clusterStart, 16);
        header = bytes.then(bytes => {
          const element = parseElementHeader(bytes, 0);
          if (element.id !== 0x1f43b675) throw new SafeError('invalid_cluster_header');
          return element.dataOffset;
        });
        clusterHeaders.set(entry.clusterPosition, header);
      }
      const clusterHeaderSize = await header;
      const selected = group.map(ordinal => entries[ordinal]!);
      const blocks = await readTargetedBlocks(workerReader, segment.segmentDataOffset, selected, numbers, segment.info.timestampScale, 1, undefined, { clusterHeaderSize, clusterPosition: entry.clusterPosition });
      signal.throwIfAborted();
      if (blocks.length !== group.length || blocks.some((block, index) => !numbers.has(block.trackNumber) || block.timestampMs !== selected[index]!.time * (segment.info.timestampScale / 1000000))) throw new SafeError('subtitle_block_missing');
      // Share a header only after the corresponding indexed subtitle blocks passed validation.
      verifiedClusterHeaders.put(headerIdentity, entry.clusterPosition, clusterHeaderSize);
      for (const [index, ordinal] of group.entries()) {
        checkpoint.put(ordinal, [blocks[index]!]);
        updatePreview();
        progress?.(++completed, entries.length);
        if (completed % 16 === 0) await checkpoint.save();
      }
      } catch (error) {
        // A failed header read must not stay cached for the other groups of that cluster.
        const position = entries[group[0]!]!.clusterPosition;
        if (verifiedClusterHeaders.get(headerIdentity, position) === undefined) clusterHeaders.delete(position);
        if (!slow.requeue(group, error)) throw error;
      }
    }
    } catch (error) {
      firstError ??= error;
      cancellation.abort(error);
      throw error;
    }
  }
  // Groups requeued after the other readers drained the queue get another (smaller) round.
  while (!firstError && next < jobs.length) await Promise.allSettled(Array.from({ length: Math.min(slow.allowed, jobs.length - next) }, (_, index) => worker(index)));
  await previewWriting;
  if (checkpoint.completed) await checkpoint.save();
  if (firstError) throw firstError;
  const blocks = checkpoint.blocks();
  blocks.sort((a, b) => a.timestampMs - b.timestampMs);
  const data = assembleSubtitle(track, blocks);
  const text = await convertToSrt(data, getSubtitleFormat(track.codecId), config.ffmpegPath);
  return { text, track: { number: track.trackNumber, language: track.language || 'und' }, reads: range.stats, elapsedMs: Math.round(performance.now() - started), resumedEntries, requeued: slow.requeued, checkpointKey: checkpoint.key, cues: (text.match(/ --> /g) || []).length, source: 'mkv', sidecarFallback };
  } catch (error) {
    cancellation.abort(error);
    // A caller-requested stop keeps the checkpoint like a timeout, but is not a failure of the swarm.
    if (stop?.aborted) throw new SafeError('extraction_cancelled');
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) throw new SafeError('extraction_timeout');
    throw error;
  }
}
