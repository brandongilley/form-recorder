'use strict';

/**
 * Replays a recording against the live page.
 *
 * The two things that make replay work are both about time, not clicking:
 *  - `FRSelector.resolve` waits for the element to exist instead of assuming it,
 *  - `settle()` waits for the page to stop being busy before the next step.
 *
 * Values come from the recording unless a data row overrides them by fieldKey.
 */
(function (global) {
  // Replacing this mid-replay would hand `abort` a fresh object with nothing
  // running, leaving the real replay unstoppable.
  if (global.FRPlayer) return;

  const { STEP, PARAMETERIZABLE } = global.FRSchema;
  const S = global.FRSelector;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let aborted = false;
  let running = false;

  // -------------------------------------------------------------------------
  // Waiting
  // -------------------------------------------------------------------------

  /** Resolves once the DOM has been still for `quietMs`, or after `maxMs`. */
  function quiet(quietMs, maxMs) {
    return new Promise((resolve) => {
      let done = false;
      let timer = null;

      const finish = () => {
        if (done) return;
        done = true;
        observer.disconnect();
        clearTimeout(timer);
        clearTimeout(hardStop);
        resolve();
      };

      const observer = new MutationObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(finish, quietMs);
      });
      observer.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, characterData: true
      });

      timer = setTimeout(finish, quietMs);
      const hardStop = setTimeout(finish, maxMs);
    });
  }

  const isBusy = () => !!document.querySelector('[aria-busy="true"]');

  /**
   * Wait for the page to finish reacting to the last step: no aria-busy region,
   * and no DOM churn for a moment. The quiet window is long enough to cover a
   * typical input debounce, so a search kicked off by a fill is caught here
   * rather than racing the next step.
   */
  async function settle(maxMs) {
    const budget = maxMs == null ? 5000 : maxMs;
    const deadline = performance.now() + budget;

    for (let pass = 0; pass < 4; pass++) {
      while (isBusy() && performance.now() < deadline && !aborted) await sleep(60);
      const remaining = deadline - performance.now();
      if (remaining <= 0 || aborted) break;
      await quiet(250, Math.min(remaining, 2500));
      if (!isBusy()) break;
    }
  }

  // -------------------------------------------------------------------------
  // Acting on elements
  // -------------------------------------------------------------------------

  /**
   * Assign through the prototype's value setter, then fire input+change.
   * Frameworks that patch the instance property (React, Vue) only notice a
   * change made this way; a plain `el.value = x` is invisible to them.
   */
  function setNativeValue(el, value) {
    const proto = Object.getPrototypeOf(el);
    const desc =
      Object.getOwnPropertyDescriptor(proto, 'value') ||
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }

  const fire = (el, type, init) =>
    el.dispatchEvent(new Event(type, Object.assign({ bubbles: true }, init)));

  async function typeInto(el, value, mode, perCharMs) {
    el.focus();

    if (mode === 'keystrokes') {
      setNativeValue(el, '');
      fire(el, 'input');
      const text = String(value);
      for (let i = 0; i < text.length; i++) {
        if (aborted) break;
        el.dispatchEvent(new KeyboardEvent('keydown', { key: text[i], bubbles: true }));
        setNativeValue(el, text.slice(0, i + 1));
        fire(el, 'input');
        el.dispatchEvent(new KeyboardEvent('keyup', { key: text[i], bubbles: true }));
        await sleep(perCharMs == null ? 25 : perCharMs);
      }
    } else {
      setNativeValue(el, String(value == null ? '' : value));
      fire(el, 'input');
    }

    fire(el, 'change');
    el.blur();
  }

  function selectValue(el, value) {
    const wanted = Array.isArray(value) ? value.map(String) : [String(value)];
    const options = Array.from(el.options);
    const chosen = [];

    wanted.forEach((w) => {
      let opt = options.find((o) => o.value === w);
      // Data files are written by humans, who reach for the visible label.
      if (!opt) opt = options.find((o) => o.text.trim() === w.trim());
      if (!opt) opt = options.find((o) => o.text.trim().toLowerCase() === w.trim().toLowerCase());
      if (opt) chosen.push(opt);
    });

    if (!chosen.length) {
      const available = options.map((o) => `${o.value}|${o.text}`).join(', ');
      throw new Error(`No option matching ${JSON.stringify(value)}. Available: ${available}`);
    }

    if (el.multiple) options.forEach((o) => { o.selected = chosen.includes(o); });
    else el.value = chosen[0].value;

    fire(el, 'input');
    fire(el, 'change');
  }

  const TRUTHY = new Set(['true', 'yes', 'y', '1', 'on', 'checked']);
  const FALSY = new Set(['false', 'no', 'n', '0', 'off', 'unchecked', '']);

  function toBool(value, fallback) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
      const v = value.trim().toLowerCase();
      if (TRUTHY.has(v)) return true;
      if (FALSY.has(v)) return false;
    }
    return fallback;
  }

  function highlight(el, on) {
    if (on) {
      el.dataset.frPrevOutline = el.style.outline || '';
      el.style.outline = '2px solid #ff8a00';
      el.style.outlineOffset = '1px';
    } else {
      el.style.outline = el.dataset.frPrevOutline || '';
      delete el.dataset.frPrevOutline;
    }
  }

  // -------------------------------------------------------------------------
  // Data-driven values
  // -------------------------------------------------------------------------

  /**
   * The value this step should use. Precedence: an explicit data override wins,
   * then a dynamic date recomputed for today, then the recorded literal.
   */
  function valueFor(step, row, dynamicDates) {
    const canOverride = row && PARAMETERIZABLE.has(step.type) && step.fieldKey;
    if (canOverride && Object.prototype.hasOwnProperty.call(row, step.fieldKey)) {
      return { value: row[step.fieldKey], fromData: true };
    }

    if (step.dynamic && dynamicDates !== false) {
      const rendered = global.FRSchema.renderDate(step.dynamic);
      if (rendered != null) return { value: rendered, fromData: false, fromDynamicDate: true };
    }

    return { value: step.value, fromData: false };
  }

  /**
   * A radio step's selectors point at the specific option that was clicked, so
   * overriding its value would otherwise click the recorded option anyway.
   * Re-target by name + the new value.
   */
  function retargetRadio(step, value) {
    const name = step.target && step.target.name;
    if (!name) return step.target;

    const escaped = global.CSS && CSS.escape ? CSS.escape(String(value)) : String(value);
    const nameEsc = global.CSS && CSS.escape ? CSS.escape(name) : name;

    return Object.assign({}, step.target, {
      candidates: [
        { kind: 'css', sel: `input[type="radio"][name="${nameEsc}"][value="${escaped}"]`, why: 'name+value (from data)' },
        { kind: 'label', text: String(value), tag: 'input', inputType: 'radio', why: 'label text (from data)' }
      ]
    });
  }

  // -------------------------------------------------------------------------
  // Step execution
  // -------------------------------------------------------------------------

  async function runStep(step, ctx) {
    const { value, fromData, fromDynamicDate } = valueFor(step, ctx.row, ctx.dynamicDates);

    if (step.type === STEP.NAVIGATE) {
      // v1 does not drive navigation; note it and continue on the current page.
      return { skipped: true, note: `navigate to ${step.value} (not performed in v1)` };
    }

    let target = step.target;
    if (step.type === STEP.RADIO && fromData && String(value) !== String(step.value)) {
      target = retargetRadio(step, value);
    }

    const timeout = step.timeoutMs || ctx.stepTimeoutMs;
    const hit = await S.resolve(target, { timeout });

    if (!hit) {
      const tried = (target.candidates || []).map((c) => `${c.why}: ${c.sel || c.text || c.name}`);
      throw new Error(
        `Could not find "${step.target && (step.target.label || step.target.text) || step.fieldKey}". ` +
        `Tried ${tried.length} selector(s): ${tried.join(' | ')}`
      );
    }

    const el = hit.el;
    if (ctx.highlight) highlight(el, true);
    try {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });

      switch (step.type) {
        case STEP.WAIT_FOR:
          break; // resolving it was the whole job

        case STEP.FILL:
          if (step.unsupported) return { skipped: true, note: step.unsupported };
          await typeInto(el, value, ctx.typeMode, ctx.perCharMs);
          break;

        case STEP.SELECT:
          selectValue(el, value);
          break;

        case STEP.CHECK: {
          const want = toBool(value, !!step.value);
          if (el.checked !== want) el.click();
          break;
        }

        case STEP.RADIO:
          if (!el.checked) el.click();
          break;

        case STEP.CLICK:
          el.click();
          break;

        case STEP.KEY:
          el.focus();
          el.dispatchEvent(new KeyboardEvent('keydown', { key: step.value, bubbles: true, cancelable: true }));
          el.dispatchEvent(new KeyboardEvent('keyup', { key: step.value, bubbles: true, cancelable: true }));
          break;

        default:
          return { skipped: true, note: `unknown step type "${step.type}"` };
      }
    } finally {
      if (ctx.highlight) setTimeout(() => highlight(el, false), 250);
    }

    return {
      matchedBy: hit.candidate.why,
      note: hit.note || null,
      usedValue: PARAMETERIZABLE.has(step.type) ? value : undefined,
      fromData,
      fromDynamicDate: !!fromDynamicDate
    };
  }

  // -------------------------------------------------------------------------
  // Runner
  // -------------------------------------------------------------------------

  /**
   * @param {object} recording
   * @param {object} [options] row, speed (0..1 of original human pacing),
   *   highlight, typeMode ('instant'|'keystrokes'), stepTimeoutMs, onProgress
   */
  async function run(recording, options) {
    if (running) return { ok: false, error: 'A replay is already running in this tab.' };

    const opts = options || {};
    const ctx = {
      row: opts.row || null,
      highlight: opts.highlight !== false,
      typeMode: opts.typeMode || 'instant',
      perCharMs: opts.perCharMs,
      stepTimeoutMs: opts.stepTimeoutMs || 10000,
      dynamicDates: opts.dynamicDates !== false
    };
    const speed = typeof opts.speed === 'number' ? opts.speed : 0;
    const report = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

    running = true;
    aborted = false;

    const steps = recording.steps || [];
    const results = [];
    const startedAt = performance.now();
    let prevOffset = 0;

    try {
      for (let i = 0; i < steps.length; i++) {
        if (aborted) {
          return { ok: false, aborted: true, completed: i, total: steps.length, results };
        }

        const step = steps[i];

        // Optional human-pacing: replay the gaps the person actually left.
        if (speed > 0 && step.tsOffsetMs != null) {
          const gap = Math.min((step.tsOffsetMs - prevOffset) * speed, 5000);
          if (gap > 0) await sleep(gap);
          prevOffset = step.tsOffsetMs;
        }

        report({ phase: 'step', index: i, total: steps.length, step });

        let outcome;
        try {
          outcome = await runStep(step, ctx);
        } catch (err) {
          const failure = {
            ok: false,
            completed: i,
            total: steps.length,
            failedIndex: i,
            failedStep: step,
            error: String(err && err.message ? err.message : err),
            results
          };
          report({ phase: 'failed', index: i, total: steps.length, step, error: failure.error });
          return failure;
        }

        results.push(Object.assign({ index: i, id: step.id, type: step.type }, outcome));
        report({ phase: 'done-step', index: i, total: steps.length, step, outcome });

        await settle();
      }

      const summary = {
        ok: true,
        completed: steps.length,
        total: steps.length,
        durationMs: Math.round(performance.now() - startedAt),
        results
      };
      report({ phase: 'finished', total: steps.length, summary });
      return summary;
    } finally {
      running = false;
    }
  }

  global.FRPlayer = {
    run,
    abort: () => { aborted = true; },
    isRunning: () => running,
    // exported for the standalone test harness
    _internals: { settle, quiet, valueFor, toBool, selectValue, setNativeValue }
  };
})(typeof self !== 'undefined' ? self : this);
