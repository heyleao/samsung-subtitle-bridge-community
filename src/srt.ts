import { SafeError } from './types.js';

/** FFmpeg retains ASS positioning overrides in SRT; Samsung may display them literally. */
export function cleanSrt(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\{\\[^{}\r\n]*\}/g, '');
}

const timing = /^\d{2,}:[0-5]\d:[0-5]\d,\d{3} --> \d{2,}:[0-5]\d:[0-5]\d,\d{3}$/;

/** Blank ASS display lines must not become SRT cue separators. */
export function playableSrt(input: string): string {
  if (Buffer.byteLength(input) > 4 * 1024 * 1024) throw new SafeError('subtitle_cache_budget');
  const text = cleanSrt(input).replace(/^\uFEFF/, '');
  const lines = text.split('\n', 100001);
  if (lines.length > 100000) throw new SafeError('subtitle_line_budget');
  const cues: string[] = [];
  let header: string[] | undefined, body: string[] = [];
  function finish() {
    if (header && body.some(line => line.trim())) cues.push([...header, ...body].join('\n'));
    body = [];
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (/^\d+$/.test(line) && timing.test(lines[index + 1] || '') && (index === 0 || !lines[index - 1]!.trim())) {
      finish(); header = [line, lines[++index]!];
      if (cues.length >= 3000) throw new SafeError('subtitle_index_budget');
    } else if (line.trim()) {
      if (!header) throw new SafeError('invalid_cached_subtitle');
      body.push(line);
    }
  }
  finish();
  if (!cues.length || cues.length > 3000) throw new SafeError('invalid_cached_subtitle');
  return cues.join('\n\n') + (text.endsWith('\n\n') ? '\n\n' : '\n');
}
