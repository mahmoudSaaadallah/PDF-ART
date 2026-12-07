import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, CSSProperties, FocusEvent, KeyboardEvent, PointerEvent } from 'react';
import type { PagePreview, PdfIssue, TextTarget } from './pdf-engine';
import type { PdfRequest, PdfResponse } from './pdf-worker';

type Preview = Extract<PdfResponse, { kind: 'preview' }>;
type Draft = { target: TextTarget; value: string };
type Issue = PdfIssue | 'engine';

const messages: Record<Issue, string> = {
  open: 'الملف ده ما اتفتحش كملف PDF.',
  password: 'الملف ده محتاج كلمة مرور.',
  page: 'الصفحة دي ما اتعرضتش.',
  memory: 'المتصفح ما قدرش يفتح الملف في الذاكرة.',
  signed: 'الملف موقّع رقميًا، والتعديل عليه متوقف.',
  protected: 'الملف محمي، والتعديل عليه متوقف.',
  'unsupported-text': 'تركيب النص ده محتاج طريقة تحرير مختلفة.',
  'unsupported-input': 'النص فيه حروف أو علامات المحرّر ما بيدعمهاش في العنصر ده.',
  'arabic-font': 'ترميز الخط المضمّن أو أشكال الحروف المتاحة فيه ما تسمحش بحفظ التعديل ده بنفس الخط.',
  font: 'الخط الأصلي ما قدرش يرسم كل الحروف الجديدة. جرّب كتابة مختلفة.',
  formatting: 'التعديل ده بيعدّي بين أكتر من تنسيق. عدّل كل جزء من النص لوحده عشان تحافظ على الخطوط الأصلية.',
  overflow: 'النص الجديد مش هيساع في مكانه بنفس الحجم. جرّب نصًا أقصر.',
  fidelity: 'الحفظ كان هيغيّر أجزاء تانية في الصفحة، فالتعديل ما اتطبّقش.',
  save: 'المتصفح ما قدرش يحفظ النسخة المعدّلة.',
  engine: 'محرّك PDF ما قدرش يكمل العملية. جرّب فتح الملف مرة تانية.',
};

const arabicNumber = new Intl.NumberFormat('ar-EG', { maximumFractionDigits: 1 });

export function App() {
  const [view, setView] = useState<Preview>();
  const [draft, setDraft] = useState<Draft>();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [displayWidth, setDisplayWidth] = useState(0);
  const worker = useRef<Worker>(null);
  const busyRef = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const inlineInput = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const pageElement = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => () => worker.current?.terminate(), []);

  const page = view?.page;
  const target = draft?.target;
  const hasChanges = Boolean(draft && draft.value !== draft.target.text);

  useEffect(() => {
    if (!page || !canvas.current) return;
    const context = canvas.current.getContext('2d');
    context?.putImageData(new ImageData(page.pixels, page.width, page.height), 0, 0);
  }, [page]);

  useEffect(() => {
    const element = pageElement.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setDisplayWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [Boolean(page)]);

  useEffect(() => {
    if (!target) return;
    const input = inlineInput.current;
    input?.focus({ preventScroll: true });
    input?.select();
  }, [target]);

  function request(message: PdfRequest): Promise<Exclude<PdfResponse, { kind: 'error' }>> {
    worker.current ??= new Worker(new URL('./pdf-worker.ts', import.meta.url), { type: 'module' });
    const channel = worker.current;
    return new Promise((resolve, reject) => {
      channel.onmessage = (event: MessageEvent<PdfResponse>) => {
        const response = event.data;
        if (response.kind === 'error') reject(new Error(messages[response.issue]));
        else resolve(response);
      };
      channel.onerror = () => {
        channel.terminate();
        worker.current = null;
        reject(new Error(messages.engine));
      };
      const transfers = message.kind === 'open' ? [message.bytes] : [];
      channel.postMessage(message, transfers);
    });
  }

  async function run(operation: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : messages.engine);
      inlineInput.current?.focus({ preventScroll: true });
    } finally {
      setBusy(false);
      busyRef.current = false;
    }
  }

  async function commit(): Promise<Preview | undefined> {
    if (!draft || !view) return view;
    if (draft.value === draft.target.text) {
      setDraft(undefined);
      return view;
    }

    const response = await request({
      kind: 'edit',
      index: view.pageIndex,
      target: draft.target,
      replacement: draft.value,
    });
    if (response.kind !== 'preview') throw new Error(messages.engine);
    setDraft(undefined);
    setView(response);
    setStatus('اتحفظ التعديل داخل الملف المفتوح.');
    return response;
  }

  function selectText(next: TextTarget) {
    void run(async () => {
      if (next.index === target?.index) return;
      const updated = await commit();
      const current = updated?.page.targets.find(item =>
        item.text === next.text && item.rect.x === next.rect.x && item.rect.y === next.rect.y);
      if (!current?.editable || updated?.restriction) return;
      setDraft({ target: current, value: current.text });
      setStatus('');
    });
  }

  function leaveText() {
    if (busyRef.current) return;
    if (!hasChanges) {
      setDraft(undefined);
      return;
    }
    void run(async () => { await commit(); });
  }

  function handleKey(event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && (target?.lineCount === 1 || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      leaveText();
    } else if (event.key === 'Escape') {
      setDraft(undefined);
      setError('');
    } else if (event.key === 'Tab' && target && page) {
      const targets = page.targets.filter(item => item.editable);
      const next = targets[targets.findIndex(item => item.index === target.index) + (event.shiftKey ? -1 : 1)];
      if (next) {
        event.preventDefault();
        selectText(next);
      }
    }
  }

  async function acceptFile(bytes: ArrayBuffer, filename: string) {
    const result = await request({ kind: 'open', bytes });
    if (result.kind !== 'preview') throw new Error(messages.engine);
    setView(result);
    setName(filename);
    setDraft(undefined);
    setStatus('');
  }

  function openFile(file: File) {
    void run(async () => {
      await commit();
      await acceptFile(await file.arrayBuffer(), file.name);
    });
  }

  function openSample() {
    void run(async () => {
      await commit();
      const response = await fetch(import.meta.env.BASE_URL + 'sample.pdf');
      if (!response.ok) throw new Error(messages.open);
      await acceptFile(await response.arrayBuffer(), 'quotation-sample.pdf');
    });
  }

  function movePage(index: number) {
    void run(async () => {
      await commit();
      const result = await request({ kind: 'page', index });
      if (result.kind !== 'preview') throw new Error(messages.engine);
      setView(result);
      setStatus('');
    });
  }

  function download() {
    void run(async () => {
      await commit();
      const result = await request({ kind: 'download' });
      if (result.kind !== 'file') throw new Error(messages.engine);
      const url = URL.createObjectURL(new Blob([result.bytes], { type: 'application/pdf' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = name.replace(/\.pdf$/i, '') + '-edited.pdf';
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  function keepEditingUntilClick(event: PointerEvent) {
    if (draft) event.preventDefault();
  }

  const visibleTargets = page?.targets.filter(item => item.editable) ?? [];
  const restriction = view?.restriction ? messages[view.restriction] : '';
  const editorFont = (target?.family || target?.font)?.replace(/^[A-Z]{6}\+/, '').replace(/^SegoeUI.*$/i, 'Segoe UI');

  return (
    <>
      <header className="topbar">
        <div className="brand"><span className="stamp" aria-hidden="true">PDF</span><span>محرّر PDF</span></div>
        {name && <bdi className="filename" title={name}>{name}</bdi>}
        <div className="top-actions">
          <input ref={fileInput} type="file" accept="application/pdf,.pdf" hidden onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) openFile(file);
          }} />
          <button type="button" className="control" data-editor-action onPointerDown={keepEditingUntilClick}
            onClick={() => fileInput.current?.click()} disabled={busy}>فتح ملف</button>
          <button type="button" className="control primary" data-editor-action onPointerDown={keepEditingUntilClick}
            onClick={download} disabled={!view || busy}>تنزيل PDF</button>
        </div>
      </header>

      <main className={dragging ? 'workspace dragging' : 'workspace'} aria-busy={busy}
        onDragOver={event => { event.preventDefault(); setDragging(true); }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
        onDrop={event => {
          event.preventDefault();
          setDragging(false);
          const file = event.dataTransfer.files[0];
          if (file) openFile(file);
        }}>
        {!view || !page ? (
          <section className="empty">
            <div className="document-mark" aria-hidden="true"><span>PDF</span></div>
            <h1>افتح ملف PDF</h1>
            <p>اسحب الملف هنا، أو اختاره من جهازك.</p>
            <div className="empty-actions">
              <button type="button" className="control primary" onClick={() => fileInput.current?.click()} disabled={busy}>اختيار ملف</button>
              <button type="button" className="control" onClick={openSample} disabled={busy}>جرّب ملف مثال</button>
            </div>
            <p className="local-note">الملف بيتعالج على جهازك.</p>
          </section>
        ) : (
          <section className="document" aria-label="صفحة المستند">
            <nav className="pagebar" aria-label="التنقّل بين الصفحات">
              <div className="page-controls">
                <button type="button" className="control arrow" aria-label="الصفحة السابقة" data-editor-action
                  onPointerDown={keepEditingUntilClick} onClick={() => movePage(view.pageIndex - 1)}
                  disabled={view.pageIndex === 0 || busy}>›</button>
                <span>صفحة {arabicNumber.format(view.pageIndex + 1)} من {arabicNumber.format(view.pageCount)}</span>
                <button type="button" className="control arrow" aria-label="الصفحة التالية" data-editor-action
                  onPointerDown={keepEditingUntilClick} onClick={() => movePage(view.pageIndex + 1)}
                  disabled={view.pageIndex + 1 === view.pageCount || busy}>‹</button>
              </div>
              {name && <bdi className="compact-filename">{name}</bdi>}
            </nav>
            <div className="paper" ref={pageElement}>
              <canvas ref={canvas} width={page.width} height={page.height}
                aria-label={'معاينة صفحة ' + arabicNumber.format(view.pageIndex + 1)} />
              {!restriction && visibleTargets.map(item => {
                const style = position(item, page);
                const label = (item.lineCount > 1 ? 'تعديل الفقرة: ' : 'تعديل النص: ') + item.text.replace(/\n/gu, ' ');
                if (item.index === target?.index && draft) {
                  const scale = (displayWidth || 650) / page.pointsWide;
                  const multiline = item.lineCount > 1;
                  const editorStyle: CSSProperties = {
                    ...style,
                    fontSize: item.fontSize * scale,
                    lineHeight: multiline ? item.lineHeight * scale + 'px' : undefined,
                    height: multiline ? Math.max(item.rect.height / page.width * (displayWidth || 650),
                      item.lineCount * item.lineHeight * scale) : style.height,
                    fontFamily: (editorFont ? JSON.stringify(editorFont) + ', ' : '') + '"Segoe UI", sans-serif',
                    fontWeight: Math.max(400, item.fontWeight),
                    fontStyle: item.italic ? 'italic' : 'normal',
                    color: item.color,
                  };
                  const editorProps = {
                    ref: (element: HTMLInputElement | HTMLTextAreaElement | null) => { inlineInput.current = element; },
                    dir: item.rtl ? 'rtl' : 'ltr',
                    'aria-label': label,
                    'aria-invalid': Boolean(error),
                    'aria-describedby': error ? 'editor-status' : undefined,
                    spellCheck: false,
                    style: editorStyle,
                    value: draft.value,
                    readOnly: busy,
                    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
                      setDraft({ target: item, value: event.target.value });
                      setError('');
                    },
                    onKeyDown: handleKey,
                    onBlur: (event: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
                      if ((event.relatedTarget as HTMLElement | null)?.closest('[data-editor-action]')) return;
                      leaveText();
                    },
                  };
                  return multiline
                    ? <textarea key={item.index} className="inline-editor inline-paragraph" {...editorProps} />
                    : <input key={item.index} className="inline-editor" enterKeyHint="done" {...editorProps} />;
                }
                return (
                  <button key={item.index} type="button" className="text-target" style={style}
                    data-editor-action aria-label={label}
                    onPointerDown={keepEditingUntilClick} onClick={() => selectText(item)} />
                );
              })}
            </div>
          </section>
        )}
        <p id="editor-status" className={error ? 'feedback error' : 'feedback'} role="status" aria-live="polite">
          {error || (busy ? 'جاري معالجة الملف…' :
            status || restriction || (view
              ? (visibleTargets.length ? 'اضغط على نص لتعديله. التعديل بيتطبّق تلقائي لما تنتقل لعنصر تاني.'
                : 'الصفحة دي للعرض. مفيهاش نص مناسب للتعديل في النسخة الحالية.')
              : ''))}
        </p>
      </main>
    </>
  );
}

function position(target: TextTarget, page: PagePreview): CSSProperties {
  return {
    left: target.rect.x / page.width * 100 + '%',
    top: target.rect.y / page.height * 100 + '%',
    width: target.rect.width / page.width * 100 + '%',
    height: target.rect.height / page.height * 100 + '%',
  };
}
