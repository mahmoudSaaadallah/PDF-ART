type Forms = [isolated?: string, final?: string, initial?: string, medial?: string];

const forms = new Map<string, Forms>();
// These Unicode ranges list each letter's forms in isolated, final, initial, medial order.
for (const [first, last] of [[0xfe80, 0xfefc], [0xfb50, 0xfba3], [0xfbfc, 0xfbff]] as const) {
  for (let code = first; code <= last; code++) {
    const glyph = String.fromCodePoint(code);
    const base = first === 0xfbfc ? '\u06cc' : glyph.normalize('NFKC');
    const variants = forms.get(base) ?? [];
    variants.push(glyph);
    forms.set(base, variants);
  }
}
forms.set('ى', ['\ufeef', '\ufef0', '\ufbe8', '\ufbe9']);
forms.set('ـ', ['ـ', 'ـ', 'ـ', 'ـ']);

export const arabicLetter = /(?=\p{Script=Arabic})\p{Letter}/u;
const arabicInput = /^(?:(?=\p{Script=Arabic})\p{Letter}|[0-9٠-٩۰-۹ ـ،؛؟.!:\-])+$/u;
const digit = /^\p{Decimal_Number}$/u;

export function normalizeArabic(text: string): string {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
}

export function supportsArabic(text: string): boolean {
  return arabicInput.test(text) && [...text].every(character => !arabicLetter.test(character) || forms.has(character));
}

export function visualArabic(text: string): string {
  return (text.match(/\p{Decimal_Number}+|./gu) ?? []).reverse().join('');
}

export function shapeArabic(text: string, glyphs: Map<string, number>): number[] | undefined {
  const characters = [...text];
  const visual: number[][] = [];
  for (let index = 0; index < characters.length; index++) {
    const character = characters[index]!;
    const ligature = character + (characters[index + 1] ?? '');
    const joinPrevious = Boolean(forms.get(characters[index - 1] ?? '')?.[2]);
    const pairForms = ligature.length === 2 ? forms.get(ligature) : undefined;
    const pairCode = glyphs.get(pairForms?.[joinPrevious ? 1 : 0] ?? '');
    if (pairCode !== undefined) {
      visual.push([pairCode]);
      index++;
      continue;
    }

    const variants = forms.get(character);
    const connectedLeft = Boolean(variants?.[2] && forms.get(characters[index + 1] ?? '')?.[1]);
    const connectedRight = Boolean(variants?.[1] && joinPrevious);
    const form = connectedLeft ? (connectedRight ? 3 : 2) : connectedRight ? 1 : 0;
    // Some fonts assign the same initial and medial glyphs to both versions of Yeh.
    const sharedYeh = character === 'ي' && form >= 2 ? forms.get('ی')?.[form] : undefined;
    const code = glyphs.get(variants?.[form] ?? '') ?? glyphs.get(sharedYeh ?? '') ??
      (form === 0 ? glyphs.get(character) : undefined);
    if (code === undefined) return;

    if (index > 0 && digit.test(character) && digit.test(characters[index - 1]!)) visual.at(-1)!.push(code);
    else visual.push([code]);
  }
  return visual.reverse().flat();
}
