/**
 * Import a PDF and put its text on the clipboard.
 *
 * This exists because a PDF shown inside an app can have selection or copy
 * disabled, or broken, while the text layer underneath is perfectly intact.
 * Nothing here reads the app: you save the PDF, hand it over, and get the text.
 *
 * A module, not a classic script, because pdf.js ships as ESM. It talks to the
 * rest of the popup only through the globals popup.js already defines.
 */

import * as pdfjs from '../vendor/pdf.min.mjs';
import { itemsToText } from './pdftext.js';

// pdf.js parses on a worker thread, so a long document does not freeze the
// popup. The file is packaged with the extension; nothing is fetched remotely.
pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdf.worker.min.mjs');

const $ = (id) => document.getElementById(id);

/** Text that failed to reach the clipboard automatically, kept for the retry button. */
let pending = null;

function say(message, kind) {
  const el = $('pdfMeta');
  el.textContent = message;
  el.className = kind ? `meta ${kind}` : 'meta';
}

// ---------------------------------------------------------------------------
// Text extraction
// ---------------------------------------------------------------------------

async function extractText(buffer, onPage) {
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    // Nothing is rendered, so skip the machinery that only matters on screen.
    disableFontFace: true,
    isEvalSupported: false
  }).promise;

  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    onPage(n, doc.numPages);
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    pages.push(itemsToText(content.items));
    page.cleanup();
  }

  const info = await doc.getMetadata().catch(() => null);
  await doc.destroy();

  return {
    text: pages.join('\n\n').trim(),
    pageCount: pages.length,
    // An image-only PDF parses perfectly and yields nothing - worth naming,
    // because it looks identical to a bug from the outside.
    empty: pages.every((p) => !p.trim()),
    title: (info && info.info && info.info.Title) || ''
  };
}

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

/**
 * The async clipboard API needs a user gesture that has not expired, and
 * parsing a long PDF can outlive it. execCommand is the older, uglier path that
 * the clipboardWrite permission keeps open when that happens.
 */
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* gesture expired, or the popup lost focus */ }

  const scratch = document.createElement('textarea');
  scratch.value = text;
  scratch.style.cssText = 'position:fixed;top:-1000px;opacity:0';
  document.body.appendChild(scratch);
  scratch.select();

  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  scratch.remove();
  return ok;
}

function offerRetry(text) {
  pending = text;
  $('btnPdfCopy').hidden = false;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

$('btnPdfImport').addEventListener('click', () => {
  if (typeof clearError === 'function') clearError();
  $('filePdf').click();
});

$('btnPdfCopy').addEventListener('click', async () => {
  if (pending == null) return;
  const ok = await copy(pending);
  say(ok ? `Copied ${pending.length.toLocaleString()} characters.` : 'The clipboard refused the text.',
    ok ? 'ok' : 'bad');
  if (ok) { pending = null; $('btnPdfCopy').hidden = true; }
});

$('filePdf').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';                 // let the same file be picked again
  if (!file) return;

  $('btnPdfCopy').hidden = true;
  pending = null;
  say(`Reading ${file.name}…`);

  try {
    const buffer = await file.arrayBuffer();
    const result = await extractText(buffer, (n, total) => {
      if (total > 1) say(`Reading ${file.name} — page ${n} of ${total}…`);
    });

    if (result.empty) {
      say(`${file.name} has ${result.pageCount} page(s) but no text layer — it is a scan or an ` +
          'image. The text would have to be OCR\'d, which this cannot do.', 'bad');
      return;
    }

    const copied = await copy(result.text);
    const size = `${result.text.length.toLocaleString()} characters from ${result.pageCount} page(s)`;

    if (copied) {
      say(`Copied ${size}.`, 'ok');
    } else {
      say(`Read ${size}, but the clipboard needs a fresh click — press Copy.`, 'bad');
      offerRetry(result.text);
    }
  } catch (err) {
    const detail = String(err && err.message ? err.message : err);
    say(/password|encrypt/i.test(detail)
      ? `${file.name} is password protected, so its text cannot be read.`
      : `Could not read ${file.name}: ${detail}`, 'bad');
  }
});
