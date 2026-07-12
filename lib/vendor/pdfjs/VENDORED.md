Vendored from `pdfjs-dist@6.1.200` (npm), unmodified minified ESM build.

- `pdf.mjs` ← `build/pdf.min.mjs`
- `pdf.worker.mjs` ← `build/pdf.worker.min.mjs`

No CDN loading — these are bundled with the extension so `parsing/pdf-text.js` can
`import` `pdf.mjs` directly and point `GlobalWorkerOptions.workerSrc` at the local
`pdf.worker.mjs` via `chrome.runtime.getURL(...)`.

To update: `npm pack pdfjs-dist@<version>`, extract, copy `build/pdf.min.mjs` →
`pdf.mjs` and `build/pdf.worker.min.mjs` → `pdf.worker.mjs`, bump the version here.
