# PDFArt

PDFArt is a browser-based editor for changing text directly inside a PDF. The editor processes documents on your device and downloads the result as a new PDF.

## Run locally

From a checkout containing the application source, use Node.js 22.12 or newer.

```sh
npm ci
npm run dev
```

Open the local address printed by Vite. Choose a PDF or open the sample, then click a supported line or paragraph to edit it in place. Leaving the text field applies the change. Use **Download PDF** to save a copy. To try paragraph editing in the sample, click the paragraph that starts with “The quotation covers”.

## Editing support

The editor groups compatible text fragments into lines and paragraphs. When saving, it checks that each change fits within the original space and preserves its font, size, and color. A change that crosses formatting boundaries may need to be made in separate edits. The editor can display Arabic and scanned pages. Editing Arabic text and text in scans is outside the current scope.

Build the production bundle with `npm run build`.
