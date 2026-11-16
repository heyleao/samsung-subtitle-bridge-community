import { iso6393 } from 'iso-639-3';

const languages = new Map<string, { code: string; name: string }>();
for (const item of iso6393) {
  const language = { code: item.iso6392T || item.iso6393, name: item.name };
  for (const code of [item.iso6391, item.iso6392B, item.iso6392T, item.iso6393]) if (code) languages.set(code, language);
}

export function subtitleLanguage(input?: string): { code: string; label: string } {
  const tag = (input || 'und').trim().replaceAll('_', '-').toLowerCase();
  const base = tag.split('-')[0]!;
  if (base === 'pob') return { code: 'por', label: 'Portugues (Brasil)' };
  const language = languages.get(base);
  if (!language) return { code: 'und', label: 'Idioma nao identificado' };
  if (language.code === 'por') return { code: 'por', label: /-br(?:-|$)/.test(tag) ? 'Portugues (Brasil)' : 'Portugues' };
  const region = tag.split('-').slice(1).filter(value => /^[a-z0-9]{2,8}$/.test(value)).join('-');
  return { code: language.code, label: language.name + (region ? ` (${region.toUpperCase()})` : '') };
}
