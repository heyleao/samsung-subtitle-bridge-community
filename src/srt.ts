/** FFmpeg retains ASS positioning overrides in SRT; Samsung may display them literally. */
export function cleanSrt(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\{\\[^{}\r\n]*\}/g, '');
}
