type Entry = { offset: number; generation: number; nextOffset: number };
type ClassicPdf = {
  bytes: Uint8Array<ArrayBuffer>;
  text: string;
  xrefOffset: number;
  trailerOffset: number;
  startXrefOffset: number;
  entries: Map<number, Entry>;
};
type PageRef = { page: number; contents: number; generation: number };
type ContentStream = { offset: number; length: number; lengthOffset: number; lengthDigits: number; compressed: boolean; ascii85: boolean };
export type TextReplacement = {
  firstOrdinal: number;
  lastOrdinal: number;
  clear: boolean;
  adjustment?: number;
  visualText?: string;
};

const decoder = new TextDecoder('iso-8859-1');
const encoder = new TextEncoder();

export async function readFontGlyphs(bytes: Uint8Array<ArrayBuffer>, name: string): Promise<Map<string, number> | undefined> {
  const pdf = parseClassicPdf(bytes);
  if (!pdf) return;
  let reference: string | undefined;
  for (const entry of pdf.entries.values()) {
    const font = pdf.text.slice(entry.offset, entry.nextOffset);
    if (!/\/Subtype\s*\/Type0\b/u.test(font) || !/\/Encoding\s*\/Identity-H\b/u.test(font)) continue;
    const base = /\/BaseFont\s*\/([^\s<>()[\]/%]+)/u.exec(font)?.[1]?.replace(/#([\da-f]{2})/giu,
      (_, byte: string) => String.fromCharCode(parseInt(byte, 16)));
    if (base !== name) continue;
    const unicode = /\/ToUnicode\s+(\d+\s+\d+)\s+R\b/u.exec(font)?.[1];
    if (!unicode || (reference && reference !== unicode)) return;
    reference = unicode;
  }
  if (!reference) return;
  const [contents = 0, generation = -1] = reference.split(/\s+/u).map(Number);
  const stream = getContentStream(pdf, { contents, generation });
  if (!stream) return;
  return readUnicodeMap(decoder.decode(await streamBytes(pdf, stream)));
}

function readUnicodeMap(cmap: string): Map<string, number> | undefined {
  const glyphs = new Map<string, number>();
  const add = (code: number, hex: string) => {
    if (hex.length % 4) return;
    const text = hex.replace(/[\da-f]{4}/giu, unit => String.fromCharCode(parseInt(unit, 16)));
    if (!glyphs.has(text)) glyphs.set(text, code);
  };
  for (const section of cmap.matchAll(/begin(bfchar|bfrange)\s+([\s\S]*?)end\1\b/gu)) {
    if (section[1] === 'bfchar') {
      for (const pair of section[2]!.matchAll(/<([\da-f]{4})>\s*<([\da-f]+)>/giu)) {
        add(parseInt(pair[1]!, 16), pair[2]!);
      }
      continue;
    }
    for (const range of section[2]!.matchAll(/<([\da-f]{4})>\s*<([\da-f]{4})>\s*(?:<([\da-f]+)>|\[([^\]]*)\])/giu)) {
      const first = parseInt(range[1]!, 16);
      const last = parseInt(range[2]!, 16);
      if (range[4] !== undefined) {
        const values = [...range[4].matchAll(/<([\da-f]+)>/giu)];
        if (values.length !== last - first + 1) continue;
        values.forEach((value, index) => add(first + index, value[1]!));
      } else if (range[3]?.length === 4) {
        const base = parseInt(range[3], 16);
        if (base + last - first > 0xffff) continue;
        for (let code = first; code <= last; code++) add(code, (base + code - first).toString(16).padStart(4, '0'));
      }
    }
  }
  return glyphs.size ? glyphs : undefined;
}

// PDFium computes the glyph codes. Keep the source stream and replace only the
// selected string operands, including any additional runs consolidated into the first one.
export async function preserveOriginalContent(
  originalBytes: Uint8Array<ArrayBuffer>,
  generatedBytes: Uint8Array<ArrayBuffer>,
  replacements: TextReplacement[],
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const original = parseClassicPdf(originalBytes);
  const generated = parseClassicPdf(generatedBytes);
  if (!original || !generated) return;
  const originalPages = getPageRefs(original);
  const generatedPages = getPageRefs(generated);
  if (originalPages.length !== generatedPages.length) return;

  const changes = [];
  const anchors = new Set(replacements.map(edit => edit.firstOrdinal));
  for (const page of originalPages) {
    const candidate = generatedPages.find(item => item.page === page.page);
    if (!candidate || candidate.contents === page.contents) continue;
    if (originalPages.filter(item => item.contents === page.contents).length !== 1) return;
    const source = getContentStream(original, page);
    const result = getContentStream(generated, candidate);
    if (!source || !result) return;
    const before = await streamBytes(original, source);
    const after = await streamBytes(generated, result);
    const oldRuns = textRuns(before);
    const newRuns = textRuns(after);
    if (!oldRuns.length || oldRuns.length !== newRuns.length) return;
    if (oldRuns.some((run, index) => run.value !== newRuns[index]!.value && !anchors.has(index))) return;
    changes.push({ source, before, oldRuns, newRuns });
  }

  if (changes.length !== 1) return;
  const { source, before, oldRuns, newRuns } = changes[0]!;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let cursor = 0;
  for (const edit of replacements) {
    const newRun = newRuns[edit.firstOrdinal];
    if (!newRun || edit.lastOrdinal >= oldRuns.length) return;
    for (let index = edit.firstOrdinal; index <= edit.lastOrdinal; index++) {
      const run = oldRuns[index]!;
      if (run.offset < cursor) return;
      const anchor = index === edit.firstOrdinal && !edit.clear;
      const glyphs = '<' + (anchor ? newRun.value : '') + '>';
      const adjustment = anchor ? run.adjustment + (edit.adjustment ?? 0) : 0;
      const operator = adjustment ? `[${adjustment.toFixed(6)} ${glyphs}] TJ` : glyphs + ' Tj';
      const previousOperator = oldRuns[index - 1];
      const prefix = Math.max(cursor, previousOperator ? previousOperator.offset + previousOperator.length : 0);
      // Chromium tags individual shaped glyphs with their original characters.
      // A span surrounding this one operand must no longer override its new text.
      const mark = edit.visualText !== undefined && /^\s*EMC\b/u.test(decoder.decode(before.subarray(run.offset + run.length, run.offset + run.length + 40)))
        ? /\/Span\s*<<\s*\/ActualText\s*<[\da-f\s]*>\s*>>\s*BDC\b(?![\s\S]*\b(?:BDC|BMC|EMC)\b)/iu
          .exec(decoder.decode(before.subarray(prefix, run.offset)))
        : undefined;
      const actual = anchor && edit.visualText !== undefined
        ? '/Span <</ActualText <FEFF' + [...edit.visualText].map(character =>
          character.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '>>> BDC'
        : undefined;
      if (mark) {
        parts.push(before.subarray(cursor, prefix + mark.index), encoder.encode(actual ?? '/Span BMC'),
          before.subarray(prefix + mark.index + mark[0].length, run.offset), encoder.encode(operator));
      } else {
        parts.push(before.subarray(cursor, run.offset), encoder.encode(actual ? actual + '\n' + operator + '\nEMC' : operator));
      }
      cursor = run.offset + run.length;
    }
  }
  parts.push(before.subarray(cursor));
  const patched = joinBytes(parts);
  const compressed = source.compressed ? await convert(patched, new CompressionStream('deflate')) : patched;
  const data = source.ascii85 ? encodeAscii85(compressed) : compressed;

  const newLength = encoder.encode(String(data.length));
  const beforeXref = splice(
    splice(originalBytes.subarray(0, original.xrefOffset), source.offset, source.length, data),
    source.lengthOffset, source.lengthDigits, newLength,
  );
  const shift = beforeXref.length - original.xrefOffset;
  const table = original.text.slice(original.xrefOffset, original.trailerOffset)
    .replace(/^(\d{10})([ \t]+\d{5}[ \t]+n[ \t]*\r?)$/gm, (_line, offset: string, tail: string) => {
      const position = Number(offset);
      return String(position + (position > source.offset ? shift : 0)).padStart(10, '0') + tail;
    });
  const trailer = originalBytes.subarray(original.trailerOffset, original.startXrefOffset);
  const ending = encoder.encode('startxref\n' + beforeXref.length + '\n%%EOF\n');
  const xref = encoder.encode(table);
  return joinBytes([beforeXref, xref, trailer, ending]);
}

function parseClassicPdf(bytes: Uint8Array<ArrayBuffer>): ClassicPdf | undefined {
  const text = decoder.decode(bytes);
  const ending = /startxref\s+(\d+)\s+%%EOF[\r\n\t ]*$/u.exec(text);
  if (!ending) return;
  const xrefOffset = Number(ending[1]);
  const trailerOffset = text.indexOf('trailer', xrefOffset);
  if (text.slice(xrefOffset, xrefOffset + 4) !== 'xref' || trailerOffset < 0 ||
      /\/(?:Prev|XRefStm|Encrypt)\b/u.test(text.slice(trailerOffset, ending.index))) return;

  const tokens = text.slice(xrefOffset + 4, trailerOffset).trim().split(/\s+/u);
  const entries = new Map<number, Entry>();
  let i = 0;
  while (i < tokens.length) {
    const first = Number(tokens[i++]);
    const count = Number(tokens[i++]);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(count) ||
        first < 0 || count < 1 || count > (tokens.length - i) / 3) return;
    for (let id = first; id < first + count; id++) {
      const offset = Number(tokens[i++]);
      const generation = Number(tokens[i++]);
      const status = tokens[i++];
      if (status === 'f') continue;
      if (status !== 'n' || !Number.isSafeInteger(offset) || offset < 0 || offset >= xrefOffset ||
          !Number.isSafeInteger(generation) || entries.has(id)) return;
      entries.set(id, { offset, generation, nextOffset: xrefOffset });
    }
  }

  const physical = [...entries.values()].sort((a, b) => a.offset - b.offset);
  for (let index = 0; index + 1 < physical.length; index++) {
    physical[index]!.nextOffset = physical[index + 1]!.offset;
  }
  return { bytes, text, xrefOffset, trailerOffset, startXrefOffset: ending.index, entries };
}

function getPageRefs(pdf: ClassicPdf): PageRef[] {
  const pages: PageRef[] = [];
  for (const [page, entry] of pdf.entries) {
    const object = pdf.text.slice(entry.offset, entry.nextOffset);
    if (!/\/Type\s*\/Page\b/u.test(object) || /\bstream[\r\n]/u.test(object)) continue;
    const match = /\/Contents\s+(\d+)\s+(\d+)\s+R\b/u.exec(object);
    if (match) pages.push({ page, contents: Number(match[1]), generation: Number(match[2]) });
  }
  return pages;
}

function getContentStream(pdf: ClassicPdf, page: Pick<PageRef, 'contents' | 'generation'>): ContentStream | undefined {
  const object = pdf.entries.get(page.contents);
  if (!object || object.generation !== page.generation) return;
  const raw = pdf.text.slice(object.offset, object.nextOffset);
  const prefix = /^\d+\s+\d+\s+obj\s*<<(.*?)>>\s*stream[ \t]*\r?\n/su.exec(raw);
  if (!prefix || !prefix[1]) return;
  const dict = prefix[1];
  const length = /\/Length\s+(\d+)\b(?!\s+\d+\s+R\b)/u.exec(dict);
  const ascii85 = /\/Filter\s*\[\s*\/ASCII85Decode\s*\/FlateDecode\s*\]/u.test(dict);
  const compressed = ascii85 || /\/Filter\s*\/FlateDecode\b/u.test(dict);
  if (!length || !length[1] || /\/(?:DecodeParms|F)\b/u.test(dict) ||
      (/\/Filter\b/u.test(dict) && !compressed)) return;

  const offset = object.offset + prefix[0].length;
  const size = Number(length[1]);
  const lengthOffset = object.offset + prefix[0].indexOf(dict) +
    length.index + length[0].lastIndexOf(length[1]);
  if (offset + size >= object.nextOffset ||
      !/^[\r\n]*endstream\b/u.test(pdf.text.slice(offset + size, offset + size + 16))) return;
  return { offset, length: size, lengthOffset, lengthDigits: length[1].length, compressed, ascii85 };
}

function textRuns(bytes: Uint8Array<ArrayBuffer>) {
  const showText = /(<[\dA-Fa-f\s]*>|\((?:\\[\s\S]|[^\\()])*\))\s*Tj\b|\[\s*(-?(?:\d+(?:\.\d*)?|\.\d+))\s*(<[\dA-Fa-f\s]*>)\s*\]\s*TJ\b/gu;
  return Array.from(decoder.decode(bytes).matchAll(showText), run => {
    const token = (run[1] ?? run[3])!;
    const offset = run.index;
    const hex = token[0] === '<' ? token.slice(1, -1).replace(/\s/gu, '').toUpperCase()
      : literalHex(bytes.subarray(offset + 1, offset + token.length - 1));
    return { offset, length: run[0].length, value: hex.length % 2 ? hex + '0' : hex, adjustment: Number(run[2] ?? 0) };
  }).filter(run => run.value.length > 0);
}

function streamBytes(pdf: ClassicPdf, stream: ContentStream) {
  const source = pdf.bytes.subarray(stream.offset, stream.offset + stream.length);
  const data = stream.ascii85 ? decodeAscii85(source) : source;
  return stream.compressed ? convert(data, new DecompressionStream('deflate')) : data;
}

function literalHex(bytes: Uint8Array<ArrayBuffer>): string {
  let hex = '';
  for (let index = 0; index < bytes.length; index++) {
    let byte = bytes[index]!;
    if (byte === 92) {
      byte = bytes[++index]!;
      if (byte === 13 || byte === 10) {
        if (byte === 13 && bytes[index + 1] === 10) index++;
        continue;
      }
      if (byte >= 48 && byte <= 55) {
        let value = byte - 48;
        for (let count = 1; count < 3; count++) {
          const next = bytes[index + 1];
          if (next === undefined || next < 48 || next > 55) break;
          value = value * 8 + next - 48;
          index++;
        }
        byte = value & 255;
      } else {
        const escaped: Record<number, number> = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12 };
        byte = escaped[byte] ?? byte;
      }
    } else if (byte === 13) {
      if (bytes[index + 1] === 10) index++;
      byte = 10;
    }
    hex += byte.toString(16).padStart(2, '0').toUpperCase();
  }
  return hex;
}

function decodeAscii85(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const encoded = decoder.decode(bytes).replace(/[\0\t\n\f\r ]/gu, '').replace(/^<~/u, '');
  if (!encoded.endsWith('~>')) throw new Error('Invalid ASCII85 stream');
  const output: number[] = [];
  let value = 0;
  let count = 0;
  for (const digit of encoded.slice(0, -2)) {
    if (digit === 'z' && !count) {
      output.push(0, 0, 0, 0);
      continue;
    }
    if (digit < '!' || digit > 'u') throw new Error('Invalid ASCII85 digit');
    value = value * 85 + digit.charCodeAt(0) - 33;
    if (++count === 5) {
      output.push(...unpackAscii85(value));
      value = count = 0;
    }
  }
  if (count === 1) throw new Error('Invalid ASCII85 tail');
  if (count) {
    for (let i = count; i < 5; i++) value = value * 85 + 84;
    output.push(...unpackAscii85(value).slice(0, count - 1));
  }
  return Uint8Array.from(output);
}

function unpackAscii85(value: number): number[] {
  if (value > 0xffffffff) throw new Error('Invalid ASCII85 block');
  return [value >>> 24, value >>> 16 & 255, value >>> 8 & 255, value & 255];
}

function encodeAscii85(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  let output = '';
  for (let i = 0; i < bytes.length; i += 4) {
    const count = Math.min(4, bytes.length - i);
    let value = 0;
    for (let j = 0; j < 4; j++) value = value * 256 + (bytes[i + j] ?? 0);
    if (count === 4 && !value) {
      output += 'z';
      continue;
    }
    let chunk = '';
    for (let j = 0; j < 5; j++) {
      chunk = String.fromCharCode(33 + value % 85) + chunk;
      value = Math.floor(value / 85);
    }
    output += chunk.slice(0, count + 1);
  }
  return encoder.encode(output + '~>');
}

async function convert(bytes: Uint8Array<ArrayBuffer>, transform: CompressionStream | DecompressionStream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(transform)).arrayBuffer());
}

function splice(bytes: Uint8Array<ArrayBuffer>, offset: number, length: number, replacement: Uint8Array<ArrayBuffer>) {
  const output = new Uint8Array(bytes.length - length + replacement.length);
  output.set(bytes.subarray(0, offset));
  output.set(replacement, offset);
  output.set(bytes.subarray(offset + length), offset + replacement.length);
  return output;
}

function joinBytes(parts: Uint8Array<ArrayBuffer>[]): Uint8Array<ArrayBuffer> {
  const output = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}
