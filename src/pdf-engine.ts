import type { WrappedPdfiumModule } from '@embedpdf/pdfium';
import { preserveOriginalContent } from './pdf-text-stream.js';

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
  fontWeight: number;
  italic: boolean;
  color: string;
  embedded: boolean;
  fontHandle: number;
  bounds: Bounds;
  matrix: Matrix;
  rtl: boolean;
  editable: boolean;
};
type TextGroup = { first: TextObject; last: TextObject; text: string; bounds: Bounds };
export type TextTarget = Pick<TextObject,
  'index' | 'text' | 'font' | 'family' | 'fontSize' | 'fontWeight' | 'italic' | 'color' | 'rtl' | 'editable'> & {
  rect: PageRect;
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
  | 'unsupported-text' | 'unsupported-input' | 'font' | 'overflow' | 'fidelity' | 'save';

export class PdfError extends Error {
  constructor(readonly issue: PdfIssue) {
    super(issue);
  }
}

const textType = 1;
const bitmapBgra = 4;
const renderFlags = 0x01 | 0x10; // Show annotations and request RGBA byte order.
const rtlText = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/u;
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
      const targets = groupTextObjects(this.readTextObjects(page)).map(({ first: item, text, bounds }) => ({
        index: item.index,
        text,
        font: item.font,
        family: item.family,
        fontSize: item.fontSize,
        fontWeight: item.fontWeight,
        italic: item.italic,
        color: item.color,
        rtl: item.rtl,
        editable: item.editable,
        rect: this.deviceRect(page, image.width, image.height, bounds),
      }));
      return { ...image, targets };
    });
  }

  async replaceText(pageIndex: number, target: TextTarget, replacement: string): Promise<Uint8Array<ArrayBuffer>> {
    const restriction = this.editRestriction;
    if (restriction) throw new PdfError(restriction);
    if (!replacement.trim() || replacement === target.text || !supportedInput.test(replacement)) {
      throw new PdfError('unsupported-input');
    }
    replacement = normalizeText(replacement);
    const bytes = this.api.pdfium.HEAPU8.slice(this.source, this.source + this.sourceLength);
    const candidate = PdfDocument.open(this.api, bytes);
    try {
      return await candidate.editDocument(bytes, pageIndex, target, replacement);
    } finally {
      candidate.close();
    }
  }

  private async editDocument(source: Uint8Array<ArrayBuffer>, pageIndex: number, target: TextTarget, replacement: string) {
    const { generated, before, original, sourceArea } = this.withPage(pageIndex, page => {
      const objects = this.readTextObjects(page);
      const group = groupTextObjects(objects).find(item => item.first.index === target.index);
      if (!group?.first.editable || group.text !== target.text) throw new PdfError('unsupported-text');
      const original = group.first;

      if (original.embedded) {
        // Verify new characters against runs painted with this exact embedded font.
        const verifiedCharacters = new Set(
          objects.filter(item => item.fontHandle === original.fontHandle).flatMap(item => [...item.text]),
        );
        if ([...replacement].some(character => !verifiedCharacters.has(character))) {
          throw new PdfError('font');
        }
      }

      const before = this.render(page, 1000);
      const sourceArea = this.deviceRect(page, before.width, before.height, group.bounds);
      const object = this.api.FPDFPage_GetObject(page, target.index);
      const textByteLength = (replacement.length + 1) * 2;
      this.withBuffer(textByteLength, buffer => {
        this.api.pdfium.stringToUTF16(replacement, buffer, textByteLength);
        if (!this.api.FPDFText_SetText(object, buffer)) throw new PdfError('font');
      });

      const changed = this.readTextObjects(page).find(item => item.index === target.index);
      if (!changed || normalizeText(changed.text) !== replacement) throw new PdfError('font');
      if (!fits(group.bounds, changed.bounds)) throw new PdfError('overflow');
      if (!this.api.FPDFPage_GenerateContent(page)) throw new PdfError('save');

      return { generated: this.save(), before, original: group, sourceArea };
    });

    const output = await preserveOriginalContent(source, generated, original.first.ordinal, original.last.ordinal)
      .catch(() => undefined);
    if (!output) throw new PdfError('fidelity');
    const reopened = PdfDocument.open(this.api, output);
    try {
      if (reopened.pageCount !== this.pageCount) throw new PdfError('fidelity');
      reopened.withPage(pageIndex, exportedPage => {
        const saved = reopened.readTextObjects(exportedPage).find(item => item.index === target.index);
        if (!saved || normalizeText(saved.text) !== replacement || saved.font !== original.first.font ||
            Math.abs(saved.fontSize - original.first.fontSize) > precision ||
            !sameMatrix(original.first.matrix, saved.matrix) || !fits(original.bounds, saved.bounds)) {
          throw new PdfError('fidelity');
        }

        const after = reopened.render(exportedPage, before.width);
        const allowedArea = expandRect(sourceArea, 5);
        if (!hasIsolatedPixelChange(before, after, allowedArea)) throw new PdfError('fidelity');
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

  private readTextObjects(page: number): TextObject[] {
    const textPage = this.api.FPDFText_LoadPage(page);
    if (!textPage) return [];
    try {
      const objects: TextObject[] = [];
      const count = this.api.FPDFPage_CountObjects(page);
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
          const editable = !rtl && !graphic && Boolean(font) && a > 0 && d > 0 && Math.abs(b) < precision &&
            Math.abs(c) < precision && right > left && top > bottom && renderMode === 0;
          if (renderMode === 3) continue; // Invisible OCR layer.
          objects.push({
            index, ordinal: textOrdinal, text, font, family,
            fontSize: rawSize * Math.hypot(c, d), fontWeight, italic, color,
            embedded: this.api.FPDFFont_GetIsEmbedded(fontHandle) === 1,
            fontHandle, bounds: { left, bottom, right, top }, matrix: { a, b, c, d, x, y }, rtl, editable,
          });
        }
      });
      return objects;
    } finally {
      this.api.FPDFText_ClosePage(textPage);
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

function groupTextObjects(objects: TextObject[]): TextGroup[] {
  const groups: TextGroup[] = [];
  for (const object of objects) {
    const current = groups.at(-1);
    if (!current || !continuesText(current.last, object)) {
      groups.push({ first: object, last: object, text: object.text, bounds: { ...object.bounds } });
      continue;
    }
    const gap = object.bounds.left - current.last.bounds.right;
    if (gap > object.fontSize * 0.23 && !/\s$/u.test(current.text) && !/^\s/u.test(object.text)) {
      current.text += ' ';
    }
    current.text += object.text;
    current.last = object;
    current.bounds.left = Math.min(current.bounds.left, object.bounds.left);
    current.bounds.bottom = Math.min(current.bounds.bottom, object.bounds.bottom);
    current.bounds.right = Math.max(current.bounds.right, object.bounds.right);
    current.bounds.top = Math.max(current.bounds.top, object.bounds.top);
  }
  for (const group of groups) group.text = normalizeText(group.text);
  return groups;
}

function continuesText(previous: TextObject, next: TextObject): boolean {
  if (!previous.editable || !next.editable || previous.fontHandle !== next.fontHandle ||
      previous.color !== next.color || Math.abs(previous.fontSize - next.fontSize) > precision) return false;
  const between = next.index - previous.index;
  const gap = next.bounds.left - previous.bounds.right;
  return between === next.ordinal - previous.ordinal && next.matrix.x > previous.matrix.x &&
    Math.abs(previous.matrix.y - next.matrix.y) <= Math.max(0.5, next.fontSize * 0.13) &&
    Math.abs(previous.matrix.a - next.matrix.a) <= Math.max(0.002, next.matrix.a * 0.02) &&
    gap >= -next.fontSize * 0.3 && gap <= next.fontSize * 0.62;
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
  area: PageRect,
): boolean {
  if (before.width !== after.width || before.height !== after.height) return false;
  const beforePixels = new Uint32Array(before.pixels.buffer);
  const afterPixels = new Uint32Array(after.pixels.buffer);
  let changedInside = false;
  for (let i = 0; i < beforePixels.length; i++) {
    if (beforePixels[i] === afterPixels[i]) continue;
    const y = Math.floor(i / before.width);
    const x = i % before.width;
    if (x < area.x || x >= area.x + area.width || y < area.y || y >= area.y + area.height) return false;
    changedInside = true;
  }
  return changedInside;
}
