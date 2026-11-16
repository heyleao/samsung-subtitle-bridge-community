export function subtitleRoute(parts: string[]): { key: string; ticket?: string; preview: boolean } | null {
  const preview = parts[0] === 'preview';
  if (!preview && parts[0] !== 'subtitle') return null;
  if (!preview && parts.length === 2 && /^[a-f0-9]{64}\.srt$/.test(parts[1]!)) return { key: parts[1]!.slice(0,-4), preview };
  if (parts.length !== 3) return null;
  if (/^[a-f0-9]{64}$/.test(parts[1]!) && /^[A-Za-z0-9_-]{1,2048}\.srt$/.test(parts[2]!)) return { key: parts[1]!, ticket: parts[2]!.slice(0,-4), preview };
  const suffix = preview ? '.preview.srt' : '.srt';
  const file = parts[2]!;
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(parts[1]!) || !file.endsWith(suffix)) return null;
  const key = file.slice(0,-suffix.length);
  return /^[a-f0-9]{64}$/.test(key) ? { key, ticket: parts[1]!, preview } : null;
}
