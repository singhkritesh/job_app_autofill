// Client-side PDF text extraction via vendored pdf.js (lib/vendor/pdfjs/) — no CDN,
// no network. Browser-only (needs chrome.runtime.getURL for the worker), loaded as
// an ES module from options.js.
import * as pdfjsLib from "../lib/vendor/pdfjs/pdf.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("lib/vendor/pdfjs/pdf.worker.mjs");

export async function extractTextFromPdf(arrayBuffer) {
  const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
  const pdf = await loadingTask.promise;

  const pageTexts = [];
  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    // pdf.js emits one item per text run, so naive joining leaves runs of extra
    // whitespace between every word — that bloats the prompt sent to the LLM
    // (more prefill tokens = slower parse) for no benefit, so collapse it here.
    const pageText = textContent.items
      .map((item) => item.str)
      .join(" ")
      .replace(/[ \t]+/g, " ")
      .trim();
    pageTexts.push(pageText);
  }

  return pageTexts.join("\n\n").trim();
}
