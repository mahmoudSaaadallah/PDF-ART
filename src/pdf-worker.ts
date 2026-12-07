/// <reference lib="webworker" />
import { init } from '@embedpdf/pdfium';
import wasmUrl from '@embedpdf/pdfium/pdfium.wasm?url';
import { PdfDocument, PdfError } from './pdf-engine';
import type { PagePreview, PdfIssue, Pdfium, TextTarget } from './pdf-engine';

export type PdfRequest =
  | { kind: 'open'; bytes: ArrayBuffer }
  | { kind: 'page'; index: number }
  | { kind: 'edit'; index: number; target: TextTarget; replacement: string }
  | { kind: 'download' };

export type PdfResponse =
  | { kind: 'preview'; pageIndex: number; pageCount: number; restriction: PdfIssue | null; page: PagePreview }
  | { kind: 'file'; bytes: ArrayBuffer }
  | { kind: 'error'; issue: PdfIssue | 'engine' };

const scope = self as unknown as DedicatedWorkerGlobalScope;
const renderWidth = 1200;
let engine: Promise<Pdfium> | undefined;
let current: { document: PdfDocument; bytes: Uint8Array<ArrayBuffer> } | undefined;

function loadEngine(): Promise<Pdfium> {
  engine ??= (async () => {
    const response = await fetch(wasmUrl);
    if (!response.ok) throw new Error('PDF engine assets could not be loaded');
    const api = await init({ wasmBinary: await response.arrayBuffer() }) as Pdfium;
    api.PDFiumExt_Init();
    return api;
  })().catch((error: unknown) => {
    engine = undefined;
    throw error;
  });
  return engine;
}

function showPage(document: PdfDocument, pageIndex: number): PdfResponse {
  if (pageIndex < 0 || pageIndex >= document.pageCount) throw new PdfError('page');
  return {
    kind: 'preview',
    pageIndex,
    pageCount: document.pageCount,
    restriction: document.editRestriction,
    page: document.preview(pageIndex, renderWidth),
  };
}

function showDocument(api: Pdfium, bytes: Uint8Array<ArrayBuffer>, pageIndex: number): PdfResponse {
  const document = PdfDocument.open(api, bytes);
  try {
    const preview = showPage(document, pageIndex);
    current?.document.close();
    current = { document, bytes };
    return preview;
  } catch (error) {
    document.close();
    throw error;
  }
}

async function processRequest(request: PdfRequest): Promise<PdfResponse> {
  const api = await loadEngine();
  if (request.kind === 'open') return showDocument(api, new Uint8Array(request.bytes), 0);
  if (!current) throw new PdfError('open');
  if (request.kind === 'download') return { kind: 'file', bytes: current.bytes.slice().buffer };
  if (request.kind === 'page') return showPage(current.document, request.index);

  const bytes = await current.document.replaceText(request.index, request.target, request.replacement);
  return showDocument(api, bytes, request.index);
}

scope.addEventListener('message', async (event: MessageEvent<PdfRequest>) => {
  try {
    const answer = await processRequest(event.data);
    const transfers = answer.kind === 'preview' ? [answer.page.pixels.buffer] :
      answer.kind === 'file' ? [answer.bytes] : [];
    scope.postMessage(answer, transfers);
  } catch (error) {
    const issue = error instanceof PdfError ? error.issue : 'engine';
    scope.postMessage({ kind: 'error', issue } satisfies PdfResponse);
  }
});
