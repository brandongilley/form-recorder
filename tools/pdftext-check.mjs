/**
 * Run the popup's PDF text extraction against a real file, from the terminal.
 *
 *   node tools/pdftext-check.mjs some.pdf
 *
 * Same pdf.js build and same line-rebuilding code the extension ships, so what
 * this prints is what the Import PDF button puts on the clipboard.
 */

import { readFile } from 'node:fs/promises';
import * as pdfjs from '../extension/vendor/pdf.min.mjs';
import { itemsToText } from '../extension/popup/pdftext.js';

const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/pdftext-check.mjs <file.pdf>');
  process.exit(2);
}

// Node has no Worker for this, so pdf.js imports the worker inline - which
// means a file:// URL, not a Windows path. The extension passes an
// chrome-extension:// URL here instead.
pdfjs.GlobalWorkerOptions.workerSrc =
  new URL('../extension/vendor/pdf.worker.min.mjs', import.meta.url).href;

const data = new Uint8Array(await readFile(file));
const doc = await pdfjs.getDocument({ data, disableFontFace: true, isEvalSupported: false }).promise;

const pages = [];
for (let n = 1; n <= doc.numPages; n++) {
  const page = await doc.getPage(n);
  pages.push(itemsToText((await page.getTextContent()).items));
  page.cleanup();
}
await doc.destroy();

const text = pages.join('\n\n').trim();
console.error(`--- ${doc.numPages} page(s), ${text.length} characters ---`);
console.log(text);
