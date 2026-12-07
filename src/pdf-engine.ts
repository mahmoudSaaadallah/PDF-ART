import type { WrappedPdfiumModule } from '@embedpdf/pdfium';
import { arabicLetter, normalizeArabic, shapeArabic, supportsArabic, visualArabic } from './pdf-arabic.js';
import { preserveOriginalContent, readFontGlyphs } from './pdf-text-stream.js';

export type Pdfium = WrappedPdfiumModule & {
  pdfium: {
    HEAPU8: Uint8Array<ArrayBuffer>;
    HEAP32: Int32Array<ArrayBuffer>;
    HEAPF32: Float32Array<ArrayBuffer>;
  };
};
type Bounds = { left: number; bottom: number; right: number; top: number };
export type PageRect = { x: number; y: number; width: number; height: number };
type Matrix = { a: number; b: number; c: number; d: number; x: number; y: number };
type TextObject = {
  index: number;
  ordinal: number;
  text: string;
  font: string;
  family: string;
  fontSize: number;
  rawSize: number;
  fontWeight: number;
  italic: boolean;
  color: string;
  embedded: boolean;
  fontHandle: number;
  paragraph?: number;
  bounds: Bounds;
  matrix: Matrix;
  rtl: boolean;
  editable: boolean;
};
type TextGroup = { first: TextObject; last: TextObject; text: string; bounds: Bounds };
type StyledRun = { group: TextGroup; start: number; end: number };
type TextLine = TextGroup & { runs: StyledRun[] };
type TextBlock = { lines: TextLine[]; text: string; bounds: Bounds };
type LineEdit = { line: TextGroup; text: string; area: Bounds; shift?: number };
export type TextTarget = Pick<TextObject,
  'index' | 'text' | 'font' | 'family' | 'fontSize' | 'fontWeight' | 'italic' | 'color' | 'rtl' | 'editable'> & {
  rect: PageRect;
  lineCount: number;
  lineHeight: number;
};
export type PagePreview = {
  width: number;
  height: number;
  pointsWide: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
  targets: TextTarget[];
};

export type PdfIssue =
  | 'open' | 'password' | 'page' | 'memory' | 'signed' | 'protected'
  | 'unsupported-text' | 'unsupported-input' | 'arabic-font' | 'font' | 'formatting' | 'overflow' | 'fidelity' | 'save';

export class PdfError extends Error {
  constructor(readonly issue: PdfIssue) {
    super(issue);
  }
}

const textType = 1;
const bitmapBgra = 4;
const renderFlags = 0x01 | 0x10; // Show annotations and request RGBA byte order.
const rtlText = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/u;
const letter = /\p{Letter}/u;
const supportedInput = /^[\p{Script=Latin}\p{Number}\p{Punctuation}\p{Symbol} ]+$/u;
const iconFont = /pictos|pictogram|dingbats?|wingdings?|webdings?|font[ -]?awesome|material (?:icons?|symbols)|^symbol$/iu;
const decorativeGlyph = /^(?:\p{Co}|[•‣◦▪▫●○■□✓✔])+$/u;
const precision = 0.08;
const fitTolerance = 2;
const numberAt = (floats: Float32Array, position: number) => floats[position / 4] ?? 0;

export class PdfDocument {
  private constructor(
    readonly api: Pdfium,
    private readonly document: number,
    private readonly source: number,
    private readonly sourceLength: number,
  ) {}

  static open(api: Pdfium, bytes: Uint8Array): PdfDocument {
    if (!bytes.byteLength) throw new PdfError('open');
    const source = api.pdfium.wasmExports.malloc(bytes.byteLength);
    if (!source) throw new PdfError('memory');
    api.pdfium.HEAPU8.set(bytes, source);
    const document = api.FPDF_LoadMemDocument(source, bytes.byteLength, '');
    if (!document) {
      api.pdfium.wasmExports.free(source);
      throw new PdfError(api.FPDF_GetLastError() === 4 ? 'password' : 'open');
    }
    return new PdfDocument(api, document, source, bytes.byteLength);
  }

  get pageCount(): number {
    return this.api.FPDF_GetPageCount(this.document);
  }

  get editRestriction(): PdfIssue | null {
    if (this.api.FPDF_GetSignatureCount(this.document) > 0) return 'signed';
    if (this.api.FPDF_GetSecurityHandlerRevision(this.document) >= 0) return 'protected';
    return null;
  }

  close(): void {
    this.api.FPDF_CloseDocument(this.document);
    this.api.pdfium.wasmExports.free(this.source);
  }

  preview(pageIndex: number, width: number): PagePreview {
    return this.withPage(pageIndex, page => {
      const image = this.render(page, width);
      const targets = this.readBlocks(page, this.readTextObjects(page)).map(block => {
        const item = block.lines[0]!.first;
        return {
          index: item.index,
          text: block.text,
          font: item.font,
          family: item.family,
          fontSize: item.fontSize,
          fontWeight: item.fontWeight,
          italic: item.italic,
          color: item.color,
          rtl: item.rtl,
          editable: item.editable,
          lineCount: block.lines.length,
          lineHeight: block.lines[1] ? item.matrix.y - block.lines[1].first.matrix.y : item.fontSize,
          rect: this.deviceRect(page, image.width, image.height, block.bounds),
        };
      });
      return { ...image, targets };
    });
  }

  async replaceText(pageIndex: number, target: TextTarget, replacement: string): Promise<Uint8Array<ArrayBuffer>> {
    const restriction = this.editRestriction;
    if (restriction) throw new PdfError(restriction);
    const values = replacement.replace(/\r\n?/gu, '\n').split('\n');
    const normalize = target.rtl ? normalizeArabic : normalizeText;
    const lines = values.map(normalize);
    const supported = target.rtl ? supportsArabic : (line: string) => supportedInput.test(line);
    if (!replacement.trim() || lines.some(line => line && !supported(line)) ||
        (target.lineCount === 1 && values.length > 1)) {
      throw new PdfError('unsupported-input');
    }
    const normalized = lines.join('\n').trimEnd();
    const bytes = this.api.pdfium.HEAPU8.slice(this.source, this.source + this.sourceLength);
    if (normalized === target.text) return bytes;
    const candidate = PdfDocument.open(this.api, bytes);
    try {
      return await candidate.editDocument(bytes, pageIndex, target, normalized);
    } finally {
      candidate.close();
    }
  }

  private async editDocument(source: Uint8Array<ArrayBuffer>, pageIndex: number, target: TextTarget, replacement: string) {
    const glyphs = target.rtl ? await readFontGlyphs(source, target.font).catch(() => undefined) : undefined;
    if (target.rtl && !glyphs) throw new PdfError('arabic-font');
    const { generated, before, edits, sourceAreas } = this.withPage(pageIndex, page => {
      const objects = this.readTextObjects(page);
      const block = this.readBlocks(page, objects).find(item => item.lines[0]!.first.index === target.index);
      if (!block || block.text !== target.text || !block.lines[0]!.first.editable) {
        throw new PdfError('unsupported-text');
      }
      const before = this.render(page, 1000);
      const edits = this.layoutBlock(page, block, replacement, glyphs);
      if (!edits.length) throw new PdfError('unsupported-input');
      const charactersByFont = new Map<number, Set<string>>();
      for (const edit of edits) {
        const original = edit.line.first;
        if (!glyphs && original.embedded && edit.text) {
          // Verify characters against text painted with this exact embedded font.
          let characters = charactersByFont.get(original.fontHandle);
          if (!characters) {
            characters = new Set(objects.filter(item => item.fontHandle === original.fontHandle)
              .flatMap(item => [...item.text]));
            charactersByFont.set(original.fontHandle, characters);
          }
          if ([...edit.text].some(character => !characters.has(character))) throw new PdfError('font');
        }
        const object = this.api.FPDFPage_GetObject(page, original.index);
        if (glyphs && original.font !== target.font) throw new PdfError('formatting');
        this.setText(object, edit.text || ' ', glyphs);
        if (edit.text) {
          const next = this.objectBounds(object);
          if (glyphs) edit.shift = edit.area.right - next.right;
          if (!fits(edit.area, shiftBounds(next, edit.shift ?? 0))) throw new PdfError('overflow');
        }
      }
      if (!this.api.FPDFPage_GenerateContent(page)) throw new PdfError('save');
      const sourceAreas = edits.map(edit => expandRect(this.deviceRect(page, before.width, before.height, edit.area), 5));
      return { generated: this.save(), before, edits, sourceAreas };
    });

    const replacements = edits.map(({ line, text, shift }) => ({
      firstOrdinal: line.first.ordinal,
      lastOrdinal: line.last.ordinal,
      clear: !text,
      adjustment: shift === undefined ? undefined : -1000 * shift / (line.first.matrix.a * line.first.rawSize),
      visualText: target.rtl ? visualArabic(text) : undefined,
    }));
    const output = await preserveOriginalContent(source, generated, replacements).catch(() => undefined);
    if (!output) throw new PdfError('fidelity');
    const reopened = PdfDocument.open(this.api, output);
    try {
      if (reopened.pageCount !== this.pageCount) throw new PdfError('fidelity');
      reopened.withPage(pageIndex, exportedPage => {
        const saved = reopened.readTextObjects(exportedPage);
        for (const { line, text, area, shift } of edits) {
          const original = line.first;
          const matrix = { ...original.matrix, x: original.matrix.x + (shift ?? 0) };
          const match = saved.find(item => item.font === original.font && sameMatrix(matrix, item.matrix));
          const savedText = match && (glyphs
            ? reopened.withTextPage(exportedPage, textPage => reopened.readBoundedText(textPage, match.bounds))
            : normalizeText(match.text));
          if (text ? (!match || savedText !== text || !fits(area, match.bounds) ||
              Math.abs(match.fontSize - original.fontSize) > precision || match.color !== original.color) : match) {
            throw new PdfError('fidelity');
          }
        }

        const after = reopened.render(exportedPage, before.width);
        if (!hasIsolatedPixelChange(before, after, sourceAreas)) throw new PdfError('fidelity');
      });
      return output;
    } finally {
      reopened.close();
    }
  }

  private withPage<T>(index: number, use: (page: number) => T): T {
    const page = this.api.FPDF_LoadPage(this.document, index);
    if (!page) throw new PdfError('page');
    try {
      return use(page);
    } finally {
      this.api.FPDF_ClosePage(page);
    }
  }

  private withBuffer<T>(size: number, use: (buffer: number) => T): T {
    const buffer = this.api.pdfium.wasmExports.malloc(size);
    if (!buffer) throw new PdfError('memory');
    try {
      return use(buffer);
    } finally {
      this.api.pdfium.wasmExports.free(buffer);
    }
  }

  private setText(object: number, text: string, glyphs?: Map<string, number>): void {
    if (glyphs) {
      const codes = shapeArabic(text, glyphs);
      if (!codes) throw new PdfError('arabic-font');
      this.withBuffer(codes.length * 4, buffer => {
        this.api.pdfium.HEAP32.set(codes, buffer / 4);
        if (!this.api.FPDFText_SetCharcodes(object, buffer, codes.length)) throw new PdfError('arabic-font');
      });
      return;
    }
    const bytes = (text.length + 1) * 2;
    this.withBuffer(bytes, buffer => {
      this.api.pdfium.stringToUTF16(text, buffer, bytes);
      if (!this.api.FPDFText_SetText(object, buffer)) throw new PdfError('font');
    });
  }

  private objectBounds(object: number): Bounds {
    return this.withBuffer(16, buffer => {
      if (!this.api.FPDFPageObj_GetBounds(object, buffer, buffer + 4, buffer + 8, buffer + 12)) {
        throw new PdfError('fidelity');
      }
      const [left = 0, bottom = 0, right = 0, top = 0] = this.api.pdfium.HEAPF32.subarray(buffer / 4, buffer / 4 + 4);
      return { left, bottom, right, top };
    });
  }

  private fitsLine(page: number, line: TextGroup, value: string, glyphs?: Map<string, number>): boolean {
    if (!value || value === line.text) return true;
    return this.withBuffer(24, matrix => {
      const original = this.api.FPDFPage_GetObject(page, line.first.index);
      if (!this.api.FPDFTextObj_GetFontSize(original, matrix)) throw new PdfError('font');
      const size = numberAt(this.api.pdfium.HEAPF32, matrix);
      const scratch = this.api.FPDFPageObj_CreateTextObj(this.document, line.first.fontHandle, size);
      if (!scratch) throw new PdfError('font');
      try {
        if (!this.api.FPDFPageObj_GetMatrix(original, matrix) || !this.api.FPDFPageObj_SetMatrix(scratch, matrix)) {
          throw new PdfError('fidelity');
        }
        this.setText(scratch, value, glyphs);
        const bounds = this.objectBounds(scratch);
        return fits(line.bounds, glyphs ? shiftBounds(bounds, line.bounds.right - bounds.right) : bounds);
      } finally {
        this.api.FPDFPageObj_Destroy(scratch);
      }
    });
  }

  private layoutBlock(page: number, block: TextBlock, replacement: string, glyphs?: Map<string, number>): LineEdit[] {
    let values = replacement.split('\n');
    if (values.length > block.lines.length) throw new PdfError('overflow');
    const editsForValues = () => block.lines.flatMap((line, index) => planLineEdits(line, values[index] ?? ''));
    const edits = editsForValues();
    if (edits.some(edit => !this.fitsLine(page, edit.line, edit.text, glyphs))) {
      const sameStyle = block.lines.every(line => line.runs.length === 1 &&
        sameTextStyle(block.lines[0]!.first, line.first));
      if (block.lines.length < 2 || !sameStyle || values.some(value => !value)) throw new PdfError('overflow');
      const words = values.join(' ').split(' ');
      values = [];
      let start = 0;
      for (const line of block.lines) {
        if (start === words.length) break;
        let low = start + 1;
        let high = words.length;
        while (low <= high) {
          const middle = Math.floor((low + high) / 2);
          if (this.fitsLine(page, line, words.slice(start, middle).join(' '), glyphs)) low = middle + 1;
          else high = middle - 1;
        }
        if (high === start) throw new PdfError('overflow');
        values.push(words.slice(start, high).join(' '));
        start = high;
      }
      if (start !== words.length) throw new PdfError('overflow');
      return editsForValues();
    }
    return edits;
  }

  private withTextPage<T>(page: number, use: (textPage: number) => T): T {
    const textPage = this.api.FPDFText_LoadPage(page);
    try {
      return use(textPage);
    } finally {
      if (textPage) this.api.FPDFText_ClosePage(textPage);
    }
  }

  private readBlocks(page: number, objects: TextObject[]): TextBlock[] {
    if (!objects.some(item => item.rtl)) return groupTextBlocks(objects, () => '');
    return this.withTextPage(page, textPage => groupTextBlocks(objects, bounds => this.readBoundedText(textPage, bounds)));
  }

  private readBoundedText(textPage: number, { left, top, right, bottom }: Bounds): string {
    if (!textPage) return '';
    const args = [textPage, left - precision, top + precision, right + precision, bottom - precision] as const;
    const length = this.api.FPDFText_GetBoundedText(...args, 0, 0);
    if (!length) return '';
    return this.withBuffer((length + 1) * 2, buffer => {
      this.api.FPDFText_GetBoundedText(...args, buffer, length + 1);
      return normalizeArabic(this.api.pdfium.UTF16ToString(buffer, length * 2));
    });
  }

  private readTextObjects(page: number): TextObject[] {
    const textPage = this.api.FPDFText_LoadPage(page);
    if (!textPage) return [];
    try {
      const objects: TextObject[] = [];
      const count = this.api.FPDFPage_CountObjects(page);
      const paragraphs = this.readParagraphTags(page);
      let ordinal = 0;
      this.withBuffer(24, measurements => {
        for (let index = 0; index < count; index++) {
          const object = this.api.FPDFPage_GetObject(page, index);
          if (this.api.FPDFPageObj_GetType(object) !== textType) continue;
          const textOrdinal = ordinal++;
          const length = this.api.FPDFTextObj_GetText(object, textPage, 0, 0);
          if (length <= 2) continue;
          const text = this.withBuffer(length, buffer => {
            this.api.FPDFTextObj_GetText(object, textPage, buffer, length);
            return this.api.pdfium.UTF16ToString(buffer, length);
          });
          if (!text.trim()) continue;

          const fontHandle = this.api.FPDFTextObj_GetFont(object);
          const nameBytes = this.api.FPDFFont_GetBaseFontName(fontHandle, 0, 0);
          const font = nameBytes ? this.withBuffer(nameBytes, buffer => {
            this.api.FPDFFont_GetBaseFontName(fontHandle, buffer, nameBytes);
            return this.api.pdfium.UTF8ToString(buffer, nameBytes);
          }) : '';
          const familyBytes = this.api.FPDFFont_GetFamilyName(fontHandle, 0, 0);
          const family = familyBytes ? this.withBuffer(familyBytes, buffer => {
            this.api.FPDFFont_GetFamilyName(fontHandle, buffer, familyBytes);
            return this.api.pdfium.UTF8ToString(buffer, familyBytes);
          }) : '';
          const floats = this.api.pdfium.HEAPF32;
          if (!this.api.FPDFTextObj_GetFontSize(object, measurements)) continue;
          const rawSize = numberAt(floats, measurements);
          if (!this.api.FPDFPageObj_GetMatrix(object, measurements)) continue;
          const [a = 0, b = 0, c = 0, d = 0, x = 0, y = 0] = floats.subarray(measurements / 4, measurements / 4 + 6);
          if (!this.api.FPDFPageObj_GetBounds(object, measurements, measurements + 4,
            measurements + 8, measurements + 12)) continue;
          const [left = 0, bottom = 0, right = 0, top = 0] = floats.subarray(measurements / 4, measurements / 4 + 4);
          const fontWeight = this.api.FPDFFont_GetWeight(fontHandle);
          const italic = this.api.FPDFFont_GetItalicAngle(fontHandle, measurements) &&
            this.api.pdfium.HEAP32[measurements / 4] !== 0;
          let color = 'black';
          if (this.api.FPDFPageObj_GetFillColor(object, measurements, measurements + 4,
            measurements + 8, measurements + 12)) {
            const [r = 0, g = 0, b = 0, a = 255] = this.api.pdfium.HEAP32.subarray(measurements / 4, measurements / 4 + 4);
            color = `rgb(${r} ${g} ${b} / ${a / 255})`;
          }
          const rtl = rtlText.test(text);
          const renderMode = this.api.FPDFTextObj_GetTextRenderMode(object);
          const graphic = iconFont.test(family || font) || decorativeGlyph.test(text.trim());
          const embedded = this.api.FPDFFont_GetIsEmbedded(fontHandle) === 1;
          const editable = (!rtl || (embedded && supportsArabic(normalizeArabic(text)))) &&
            !graphic && Boolean(font) && a > 0 && d > 0 && Math.abs(b) < precision &&
            Math.abs(c) < precision && right > left && top > bottom && renderMode === 0;
          if (renderMode === 3) continue; // Invisible OCR layer.
          const mark = this.api.FPDFPageObj_GetMarkedContentID(object);
          objects.push({
            index, ordinal: textOrdinal, text, font, family,
            rawSize, fontSize: rawSize * Math.hypot(c, d), fontWeight, italic, color, embedded,
            fontHandle, paragraph: mark < 0 ? undefined : paragraphs.get(mark) ?? -mark - 2,
            bounds: { left, bottom, right, top }, matrix: { a, b, c, d, x, y }, rtl, editable,
          });
        }
      });
      return objects;
    } finally {
      this.api.FPDFText_ClosePage(textPage);
    }
  }

  private readParagraphTags(page: number): Map<number, number> {
    const tags = new Map<number, number>();
    const tree = this.api.FPDF_StructTree_GetForPage(page);
    if (!tree) return tags;
    try {
      const stack: { element: number; paragraph: number }[] = [];
      const roots = this.api.FPDF_StructTree_CountChildren(tree);
      for (let index = 0; index < roots; index++) {
        stack.push({ element: this.api.FPDF_StructTree_GetChildAtIndex(tree, index), paragraph: 0 });
      }
      const seen = new Set<number>();
      this.withBuffer(8, buffer => {
        for (let item = stack.pop(); item; item = stack.pop()) {
          const { element } = item;
          if (!element || seen.has(element)) continue;
          seen.add(element);
          // `P` and its terminator use four bytes in the UTF-16 structure tag.
          const isParagraph = this.api.FPDF_StructElement_GetType(element, buffer, 8) === 4 &&
            this.api.pdfium.UTF16ToString(buffer, 4) === 'P';
          const paragraph = isParagraph ? element : item.paragraph;
          if (paragraph) {
            const marks = this.api.FPDF_StructElement_GetMarkedContentIdCount(element);
            for (let index = 0; index < marks; index++) {
              const mark = this.api.FPDF_StructElement_GetMarkedContentIdAtIndex(element, index);
              if (mark >= 0) tags.set(mark, paragraph);
            }
          }
          const children = this.api.FPDF_StructElement_CountChildren(element);
          for (let index = 0; index < children; index++) {
            const child = this.api.FPDF_StructElement_GetChildAtIndex(element, index);
            if (child) stack.push({ element: child, paragraph });
            else if (paragraph) {
              const mark = this.api.FPDF_StructElement_GetChildMarkedContentID(element, index);
              if (mark >= 0) tags.set(mark, paragraph);
            }
          }
        }
      });
      return tags;
    } finally {
      this.api.FPDF_StructTree_Close(tree);
    }
  }

  private deviceRect(page: number, width: number, height: number, bounds: Bounds): PageRect {
    return this.withBuffer(16, coordinates => {
      this.api.FPDF_PageToDevice(page, 0, 0, width, height, 0,
        bounds.left, bounds.bottom, coordinates, coordinates + 4);
      this.api.FPDF_PageToDevice(page, 0, 0, width, height, 0,
        bounds.right, bounds.top, coordinates + 8, coordinates + 12);
      const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = this.api.pdfium.HEAP32.subarray(
        coordinates / 4, coordinates / 4 + 4,
      );
      return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
    });
  }

  private render(page: number, requestedWidth: number): Omit<PagePreview, 'targets'> {
    const pointsWide = this.api.FPDF_GetPageWidthF(page);
    const aspect = this.api.FPDF_GetPageHeightF(page) / pointsWide;
    if (!Number.isFinite(aspect) || aspect <= 0) throw new PdfError('page');
    const width = Math.max(1, Math.floor(Math.min(requestedWidth, 1800, 2800 / aspect)));
    const height = Math.max(1, Math.round(width * aspect));
    const stride = width * 4;
    return this.withBuffer(stride * height, buffer => {
      const bitmap = this.api.FPDFBitmap_CreateEx(width, height, bitmapBgra, buffer, stride);
      if (!bitmap) throw new PdfError('memory');
      try {
        this.api.FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xffffffff);
        this.api.FPDF_RenderPageBitmap(bitmap, page, 0, 0, width, height, 0, renderFlags);
        const pixels = new Uint8ClampedArray(stride * height);
        pixels.set(this.api.pdfium.HEAPU8.subarray(buffer, buffer + pixels.length));
        return { width, height, pointsWide, pixels };
      } finally {
        this.api.FPDFBitmap_Destroy(bitmap);
      }
    });
  }

  private save(): Uint8Array<ArrayBuffer> {
    const writer = this.api.PDFiumExt_OpenFileWriter();
    if (!writer) throw new PdfError('save');
    try {
      if (!this.api.PDFiumExt_SaveAsCopy(this.document, writer)) throw new PdfError('save');
      const size = this.api.PDFiumExt_GetFileWriterSize(writer);
      if (!size) throw new PdfError('save');
      return this.withBuffer(size, buffer => {
        if (this.api.PDFiumExt_GetFileWriterData(writer, buffer, size) !== size) throw new PdfError('save');
        return this.api.pdfium.HEAPU8.slice(buffer, buffer + size);
      });
    } finally {
      this.api.PDFiumExt_CloseFileWriter(writer);
    }
  }
}

function groupTextObjects(objects: TextObject[], readArabic: (bounds: Bounds) => string): TextGroup[] {
  const groups: TextGroup[] = [];
  for (const object of objects) {
    const current = groups.at(-1);
    if (!current || !continuesText(current, object)) {
      groups.push({ first: object, last: object, text: object.text, bounds: { ...object.bounds } });
      continue;
    }
    const gap = object.bounds.left - current.last.bounds.right;
    if (gap > object.fontSize * 0.23 && !/\s$/u.test(current.text) && !/^\s/u.test(object.text)) {
      current.text += ' ';
    }
    current.text += object.text;
    if (object.rtl && !current.first.rtl) current.first = { ...current.first, rtl: true };
    current.last = object;
    current.bounds.left = Math.min(current.bounds.left, object.bounds.left);
    current.bounds.bottom = Math.min(current.bounds.bottom, object.bounds.bottom);
    current.bounds.right = Math.max(current.bounds.right, object.bounds.right);
    current.bounds.top = Math.max(current.bounds.top, object.bounds.top);
  }
  for (const group of groups) {
    if (!group.first.rtl || !arabicLetter.test(group.text)) {
      group.text = normalizeText(group.text);
      continue;
    }
    group.text = readArabic(group.bounds) || normalizeArabic(group.text);
    if (!supportsArabic(group.text)) group.first = { ...group.first, editable: false };
  }
  return groups;
}

function groupTextBlocks(objects: TextObject[], readArabic: (bounds: Bounds) => string): TextBlock[] {
  const blocks: TextBlock[] = [];
  for (const line of groupStyledLines(groupTextObjects(objects, readArabic))) {
    const block = blocks.at(-1);
    if (!block || !continuesParagraph(block, line)) {
      blocks.push({ lines: [line], text: line.text, bounds: { ...line.bounds } });
      continue;
    }
    block.lines.push(line);
    block.text += '\n' + line.text;
    block.bounds.left = Math.min(block.bounds.left, line.bounds.left);
    block.bounds.right = Math.max(block.bounds.right, line.bounds.right);
    block.bounds.bottom = Math.min(block.bounds.bottom, line.bounds.bottom);
    block.bounds.top = Math.max(block.bounds.top, line.bounds.top);
  }
  return blocks;
}

function groupStyledLines(groups: TextGroup[]): TextLine[] {
  const lines: TextLine[] = [];
  for (const group of groups) {
    const line = lines.at(-1);
    const from = line?.last;
    const to = group.first;
    const size = Math.min(from?.fontSize ?? to.fontSize, to.fontSize);
    const gap = group.bounds.left - (line?.bounds.right ?? group.bounds.left);
    if (!line || !from?.editable || !to.editable || line.first.rtl || to.rtl || !from.paragraph || from.paragraph < 0 ||
        from.paragraph !== to.paragraph || to.index - from.index !== to.ordinal - from.ordinal ||
        Math.abs(from.matrix.y - to.matrix.y) > size * 0.16 || to.matrix.x <= from.matrix.x ||
        gap < -size * 0.3 || gap > size * 0.65) {
      lines.push({ ...group, bounds: { ...group.bounds }, runs: [{ group, start: 0, end: group.text.length }] });
      continue;
    }
    const previous = line.runs.at(-1)!.group;
    if (gap > size * 0.15 || /\s$/u.test(previous.last.text) || /^\s/u.test(to.text)) line.text += ' ';
    const start = line.text.length;
    line.text += group.text;
    line.runs.push({ group, start, end: line.text.length });
    line.last = group.last;
    line.bounds.right = Math.max(line.bounds.right, group.bounds.right);
    line.bounds.top = Math.max(line.bounds.top, group.bounds.top);
    line.bounds.bottom = Math.min(line.bounds.bottom, group.bounds.bottom);
  }
  return lines;
}

function planLineEdits(line: TextLine, text: string): LineEdit[] {
  if (text === line.text) return [];
  if (line.runs.length === 1 || !text) {
    return line.runs.map(({ group }) => ({ line: group, text, area: group.bounds }));
  }

  let start = 0;
  while (start < line.text.length && line.text[start] === text[start]) start++;
  let end = line.text.length;
  let replacementEnd = text.length;
  while (end > start && replacementEnd > start && line.text[end - 1] === text[replacementEnd - 1]) {
    end--;
    replacementEnd--;
  }
  const containing = line.runs.find(run => start >= run.start && end <= run.end);
  if (containing) {
    const { group } = containing;
    const value = text.slice(containing.start, containing.end + text.length - line.text.length).trim();
    return [{ line: group, text: value, area: group.bounds }];
  }

  // Preserve exact style boundaries when an edit spans several formatted runs.
  if (text.length !== line.text.length) throw new PdfError('formatting');
  let offset = 0;
  return line.runs.flatMap(run => {
    if (line.text.slice(offset, run.start) !== text.slice(offset, run.start)) throw new PdfError('formatting');
    offset = run.end;
    const value = text.slice(run.start, run.end).trim();
    return value === run.group.text ? [] : [{ line: run.group, text: value, area: run.group.bounds }];
  });
}

function continuesParagraph(block: TextBlock, line: TextLine): boolean {
  const previous = block.lines.at(-1)!;
  const from = previous.first;
  const to = line.first;
  const structured = (to.paragraph ?? 0) > 0;
  if (!from.editable || !to.editable || from.rtl !== to.rtl || ((from.rtl || !structured) && !sameTextStyle(from, to)) ||
      from.paragraph !== to.paragraph ||
      to.index - previous.last.index !== to.ordinal - previous.last.ordinal) return false;

  const size = Math.max(from.fontSize, to.fontSize);
  const baselineGap = from.matrix.y - to.matrix.y;
  if (baselineGap < size * 0.9 || baselineGap > size * 2.1) return false;
  const tagged = to.paragraph !== undefined;
  const alignmentGap = from.rtl ? previous.bounds.right - line.bounds.right : from.matrix.x - to.matrix.x;
  if (Math.abs(alignmentGap) > size * (tagged ? 1.5 : 0.55)) return false;
  if (block.lines[1]) {
    const firstGap = block.lines[0]!.first.matrix.y - block.lines[1].first.matrix.y;
    if (Math.abs(firstGap - baselineGap) > size * 0.24) return false;
  }
  // A short, untagged line often marks a paragraph ending or a separate label.
  return tagged || previous.bounds.right - previous.bounds.left >= (block.bounds.right - block.bounds.left) * 0.72 &&
    previous.bounds.right - previous.bounds.left >= (line.bounds.right - line.bounds.left) * 0.62;
}

function sameTextStyle(previous: TextObject, next: TextObject): boolean {
  return previous.editable && next.editable && previous.fontHandle === next.fontHandle &&
    previous.color === next.color && Math.abs(previous.fontSize - next.fontSize) <= precision &&
    Math.abs(previous.matrix.a - next.matrix.a) <= Math.max(0.002, next.matrix.a * 0.02);
}

function continuesText(group: TextGroup, next: TextObject): boolean {
  const previous = group.last;
  if (!sameTextStyle(previous, next) || previous.paragraph !== next.paragraph) return false;
  if (group.first.rtl !== next.rtl && letter.test(group.text) && letter.test(next.text)) return false;
  const between = next.index - previous.index;
  const leftward = next.matrix.x < previous.matrix.x;
  const gap = leftward ? previous.bounds.left - next.bounds.right : next.bounds.left - previous.bounds.right;
  return between === next.ordinal - previous.ordinal && (next.matrix.x > previous.matrix.x ||
    (leftward && (group.first.rtl || next.rtl))) &&
    Math.abs(previous.matrix.y - next.matrix.y) <= Math.max(0.5, next.fontSize * 0.13) &&
    gap >= -next.fontSize * 0.3 && gap <= next.fontSize * 0.62;
}

function shiftBounds(bounds: Bounds, shift: number): Bounds {
  return { ...bounds, left: bounds.left + shift, right: bounds.right + shift };
}

function normalizeText(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

function fits(previous: Bounds, next: Bounds): boolean {
  return next.left >= previous.left - fitTolerance && next.right <= previous.right + fitTolerance &&
    next.top <= previous.top + fitTolerance && next.bottom >= previous.bottom - fitTolerance;
}

function sameMatrix(previous: Matrix, next: Matrix): boolean {
  return (['a', 'b', 'c', 'd', 'x', 'y'] as const).every(key => Math.abs(previous[key] - next[key]) <= precision);
}

function expandRect(rect: PageRect, padding: number): PageRect {
  return {
    x: rect.x - padding,
    y: rect.y - padding,
    width: rect.width + 2 * padding,
    height: rect.height + 2 * padding,
  };
}

function hasIsolatedPixelChange(
  before: Omit<PagePreview, 'targets'>,
  after: Omit<PagePreview, 'targets'>,
  areas: PageRect[],
): boolean {
  if (before.width !== after.width || before.height !== after.height) return false;
  const beforePixels = new Uint32Array(before.pixels.buffer);
  const afterPixels = new Uint32Array(after.pixels.buffer);
  let changedInside = false;
  for (let i = 0; i < beforePixels.length; i++) {
    if (beforePixels[i] === afterPixels[i]) continue;
    const y = Math.floor(i / before.width);
    const x = i % before.width;
    if (!areas.some(area => x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height)) {
      return false;
    }
    changedInside = true;
  }
  return changedInside;
}
