# PDFArt

PDFArt is a browser-based editor for changing text directly inside a PDF. The editor processes documents on your device and downloads the result as a new PDF.

## Run locally

From a checkout containing the application source, use Node.js 22.12 or newer.

```sh
npm ci
npm run dev
```

Open the local address printed by Vite. Choose a PDF or open the sample, click a supported line of text, and start typing. Leaving the text field applies the change. Use **Download PDF** to save a copy.

## Editing support

The editor groups compatible text fragments on the same line. It checks that the replacement fits and uses the original font and size before saving. It can display Arabic and scanned pages, but editing Arabic text and text in scans is outside the current scope.

Build the production bundle with `npm run build`.
