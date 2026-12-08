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

const NAME_HINTS: [RegExp, string][] = [
  [/portugu|brasil|brazil|\bpt[-_ ]?br\b/i, 'por'], [/english|ingl[eê]s|\beng\b/i, 'eng'], [/espa[nñ]ol|spanish|castellano|latino/i, 'spa'],
  [/fran[cç]ais|french/i, 'fra'], [/deutsch|german/i, 'deu'], [/italiano|italian/i, 'ita'], [/japanese|japon[eê]s|日本語/i, 'jpn'],
];
/** Language named in a track title ("English SDH", "Português (Brasil)"), for tracks tagged und. */
export function nameLanguage(trackName?: string): string | undefined {
  if (!trackName) return;
  const found = new Set(NAME_HINTS.filter(([pattern]) => pattern.test(trackName)).map(([, code]) => code));
  return found.size === 1 ? [...found][0] : undefined;
}
/** Forced, signs-only and song tracks are partial; never prepare or present them as the main track. */
export function partialTrack(trackName?: string): boolean {
  return /forced|for[çc]ad|\bsigns?\b|\bsongs?\b|karaok|placas|letreiros/i.test(trackName || '');
}

const STOPWORDS: Record<string, string[]> = {
  por: ['não', 'você', 'que', 'uma', 'isso', 'está', 'com', 'para', 'ele', 'mas', 'muito', 'então', 'aqui', 'estou', 'também'],
  spa: ['que', 'no', 'el', 'la', 'es', 'una', 'por', 'qué', 'pero', 'eso', 'muy', 'aquí', 'estoy', 'también', 'usted'],
  eng: ['the', 'you', 'and', 'to', 'is', 'what', 'that', 'it', 'of', 'don\'t', 'this', 'are', 'have', 'we', 'your'],
  fra: ['le', 'la', 'est', 'pas', 'vous', 'que', 'je', 'une', 'les', 'ce', 'des', 'et', 'qui', 'c\'est', 'mais'],
  deu: ['und', 'ich', 'nicht', 'die', 'der', 'das', 'ist', 'du', 'sie', 'es', 'ein', 'zu', 'mit', 'wir', 'auf'],
  ita: ['che', 'non', 'è', 'di', 'il', 'un', 'per', 'sono', 'mi', 'ti', 'questo', 'cosa', 'della', 'anche', 'perché'],
};
/** Language of subtitle text by common words; undefined unless one language clearly wins. */
export function textLanguage(srt: string): string | undefined {
  const words = srt.toLowerCase().replace(/<[^>]*>|\{[^}]*\}/g, ' ').split(/[^\p{L}']+/u).filter(Boolean);
  if (words.length < 200) return;
  const scores = Object.entries(STOPWORDS).map(([code, list]) => {
    const set = new Set(list);
    return [code, words.reduce((sum, word) => sum + Number(set.has(word)), 0) / words.length] as const;
  }).sort((a, b) => b[1] - a[1]);
  const [best, second] = scores;
  return best![1] >= 0.08 && best![1] >= second![1] * 1.5 ? best![0] : undefined;
}
