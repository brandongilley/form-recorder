/**
 * Turning pdf.js text items back into lines.
 *
 * Kept apart from pdfimport.js, which cannot run outside a popup, so this part
 * can be exercised against real PDFs from the command line - see
 * tools/pdftext-check.mjs.
 *
 * A PDF stores glyph runs at coordinates, not lines. Reading the runs in file
 * order gives a wall of text with words welded together, so the lines are
 * rebuilt from the geometry.
 */

/** @param items {Array} pdf.js TextItem[] from page.getTextContent() */
export function itemsToText(items) {
  const lines = [];
  let line = null;

  for (const item of items) {
    if (typeof item.str !== 'string') continue;      // marked-content markers
    if (!item.str && !item.hasEOL) continue;

    const x = item.transform[4];
    const y = item.transform[5];
    const height = Math.abs(item.transform[3]) || 10;

    // Half a line height of drift still counts as the same line: superscripts
    // and mixed font sizes sit slightly off their neighbours' baseline. The
    // tolerance comes from the bigger of the two, because it is the body text
    // that decides how far a footnote marker is allowed to float.
    const sameLine = line && Math.abs(line.y - y) <= Math.max(line.height, height) * 0.5;

    if (!sameLine) {
      line = { y, parts: [], endX: null, height };
      lines.push(line);
    } else if (height > line.height) {
      // Anchor the line to its tallest run, so a raised marker cannot drag the
      // baseline up and strand the rest of the sentence on a line of its own.
      line.height = height;
      line.y = y;
    }

    if (line.parts.length && line.endX !== null && item.str) {
      const gap = x - line.endX;
      const previous = line.parts[line.parts.length - 1];
      // Some producers emit the space as its own item; only invent one when the
      // run does not already have it.
      if (gap > height * 0.2 && !/\s$/.test(previous) && !/^\s/.test(item.str)) {
        line.parts.push(' ');
      }
    }

    if (item.str) line.parts.push(item.str);
    line.endX = x + (item.width || 0);

    // An explicit end-of-line beats geometry: honour it by closing the line.
    if (item.hasEOL) line = null;
  }

  return lines
    .map((l) => l.parts.join('').replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');   // collapse the gaps that layout leaves behind
}
