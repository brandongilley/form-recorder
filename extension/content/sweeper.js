'use strict';

/**
 * Bulk-answer a form without recording any of it.
 *
 * The case this exists for: a long form where nearly every yes/no question is
 * "No", and only the handful that are not need touching by hand. Recording that
 * would bury the interesting steps under fifty identical clicks.
 *
 * Nothing here is written to the recording. The recorder is suspended around
 * the sweep, so a sweep can be run mid-recording without polluting it.
 */
(function (global) {
  if (global.FRSweeper) return;

  const S = global.FRSelector;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Labels that count as "No", compared after normalising. */
  const NO_WORDS = ['no'];

  /**
   * Punctuation and case are noise here: "No.", "NO" and "no" are one answer.
   * Deliberately not stripping inner words, so "No preference" stays distinct
   * from "No" and is left alone.
   */
  function normalize(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/[\s.,:;!?()"'’]+/g, ' ')
      .trim();
  }

  function isNoOption(radio, words) {
    const label = normalize(S.labelTextFor(radio));
    // A styled control with no text of its own falls back to what it submits.
    if (!label) return words.includes(normalize(radio.value));
    return words.includes(label);
  }

  /** The option currently chosen in this radio's group, if any. */
  function checkedInGroup(radio) {
    if (!radio.name) return radio.checked ? radio : null;
    const form = radio.form || document;
    const group = form.querySelectorAll(
      `input[type="radio"][name="${(window.CSS && CSS.escape) ? CSS.escape(radio.name) : radio.name}"]`);
    for (const r of group) if (r.checked) return r;
    return null;
  }

  /** A short human handle for reporting: the question, not the answer. */
  function questionFor(radio) {
    const group = radio.closest('fieldset');
    const legend = group && group.querySelector('legend');
    if (legend) return S.labelTextFor(legend) || legend.textContent.trim().replace(/\*/g, '').trim();
    return radio.name || S.labelTextFor(radio) || '(unnamed)';
  }

  /** Which step/section a control sits in, for a report that reads like the page. */
  function sectionFor(el) {
    const panel = el.closest('[role="tabpanel"], .panel, section, fieldset');
    if (!panel) return '';
    if (panel.dataset && panel.dataset.panel) return panel.dataset.panel;
    const labelledBy = panel.getAttribute && panel.getAttribute('aria-labelledby');
    const heading = labelledBy && document.getElementById(labelledBy);
    if (heading) return heading.textContent.trim();
    return (S.sectionOf && S.sectionOf(el)) || '';
  }

  // -------------------------------------------------------------------------
  // The sweep
  // -------------------------------------------------------------------------

  /**
   * @returns hits, each describing one radio worth acting on and why.
   */
  function findNoRadios(words) {
    const hits = [];

    document.querySelectorAll('input[type="radio"]').forEach((radio) => {
      if (radio.disabled) return;
      if (!isNoOption(radio, words)) return;

      const chosen = checkedInGroup(radio);
      hits.push({
        el: radio,
        question: questionFor(radio),
        section: sectionFor(radio),
        // Already right: nothing to do, but worth counting so the total adds up.
        already: radio.checked,
        // Overwriting an answer someone deliberately gave is the one outcome
        // that is not obviously harmless, so it is reported separately.
        overrides: !!chosen && chosen !== radio ? S.labelTextFor(chosen) || chosen.value : null,
        hidden: !S.isVisible(radio)
      });
    });

    return hits;
  }

  function mark(hit) {
    // click() rather than `checked = true`: it fires the input and change
    // events the page's own logic listens for, which is how conditional
    // sections open. Setting the property fires nothing.
    hit.el.click();
    return hit.el.checked;
  }

  /**
   * Steps that only exist once visited cannot be swept in one pass. Clicking
   * each tab first mounts them; the tab that was open at the start is restored
   * afterwards, so the sweep leaves the form where it found it.
   */
  async function visitAllTabs(settleMs) {
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'))
      .filter((t) => S.isVisible(t) && !t.disabled);
    if (tabs.length < 2) return { visited: 0, restored: false };

    const wasSelected = tabs.find((t) => t.getAttribute('aria-selected') === 'true');

    for (const tab of tabs) {
      tab.click();
      await sleep(settleMs);
    }

    if (wasSelected) {
      wasSelected.click();
      await sleep(settleMs);
    }
    return { visited: tabs.length, restored: !!wasSelected };
  }

  /**
   * @param options.walkTabs  visit every [role=tab] first, for wizards that
   *                          mount a step only when it is opened
   * @param options.dryRun    report what would be marked, change nothing
   * @param options.words     label texts to treat as "No"
   */
  async function markNo(options) {
    const opts = options || {};
    const words = (opts.words && opts.words.length ? opts.words : NO_WORDS).map(normalize);
    const settleMs = opts.settleMs == null ? 220 : opts.settleMs;

    // Suspended for a dry run too: previewing still opens every tab to see the
    // steps that only mount when visited, and those clicks are real. A preview
    // that writes tab-switching into the recording is worse than no preview.
    const recorder = global.FRRecorder;
    const suspend = !!(recorder && recorder.suspend);

    if (suspend) recorder.suspend();
    try {
      let tabs = { visited: 0, restored: false };
      if (opts.walkTabs) tabs = await visitAllTabs(settleMs);

      const hits = findNoRadios(words);
      const report = {
        ok: true,
        dryRun: !!opts.dryRun,
        tabsVisited: tabs.visited,
        scanned: document.querySelectorAll('input[type="radio"]').length,
        marked: 0,
        already: 0,
        overrode: 0,
        failed: 0,
        items: []
      };

      for (const hit of hits) {
        if (hit.already) {
          report.already += 1;
        } else if (opts.dryRun) {
          report.marked += 1;
          if (hit.overrides) report.overrode += 1;
        } else if (mark(hit)) {
          report.marked += 1;
          if (hit.overrides) report.overrode += 1;
        } else {
          report.failed += 1;
        }

        report.items.push({
          question: hit.question,
          section: hit.section,
          already: hit.already,
          overrides: hit.overrides,
          hidden: hit.hidden
        });
      }

      // Conditional blocks opened by these answers may contain further "No"
      // options that did not exist when the page was scanned.
      if (!opts.dryRun && report.marked) {
        await sleep(settleMs);
        const second = findNoRadios(words).filter((h) => !h.already);
        for (const hit of second) {
          if (mark(hit)) {
            report.marked += 1;
            report.items.push({
              question: hit.question,
              section: hit.section,
              already: false,
              overrides: hit.overrides,
              hidden: hit.hidden,
              revealed: true
            });
          }
        }
      }

      return report;
    } finally {
      if (suspend) recorder.resume();
    }
  }

  global.FRSweeper = { markNo, findNoRadios, normalize };
})(typeof self !== 'undefined' ? self : this);
