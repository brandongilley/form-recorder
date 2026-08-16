'use strict';

/**
 * Turns raw DOM events into semantic steps.
 *
 * Two jobs beyond plain event logging:
 *  - coalescing. A human typing "Jane" produces four `input` events; the
 *    recording should contain one "fill firstName with Jane".
 *  - noticing asynchrony. If the thing you clicked did not exist a moment ago,
 *    the recording says so, so replay waits for it instead of racing it.
 */
(function (global) {
  // A second copy over a live one would leave the first still listening, and
  // every keystroke would be recorded twice.
  if (global.FRRecorder) return;

  const { STEP } = global.FRSchema;
  const S = global.FRSelector;

  const TEXT_INPUT_TYPES = new Set([
    'text', 'email', 'tel', 'url', 'password', 'search', 'number',
    'date', 'datetime-local', 'month', 'week', 'time', 'color'
  ]);

  const CLICKABLE = [
    'button', 'a[href]', 'summary',
    '[role="tab"]', '[role="button"]', '[role="option"]', '[role="menuitem"]', '[role="link"]',
    'input[type="submit"]', 'input[type="button"]', 'input[type="reset"]'
  ].join(', ');

  let active = false;
  let onStep = null;
  let startedAt = 0;
  let seq = 0;

  /** Text control whose value we are mid-way through capturing. */
  let pending = null;

  /** Elements added to the DOM since the last emitted step. */
  let freshNodes = new Set();
  let domObserver = null;

  // -------------------------------------------------------------------------

  const isTextLike = (el) =>
    el.tagName === 'TEXTAREA' ||
    (el.tagName === 'INPUT' && TEXT_INPUT_TYPES.has(el.type));

  function emit(type, el, value, extra) {
    const step = Object.assign(
      {
        id: `s${++seq}`,
        type,
        fieldKey: el ? S.fieldKeyFor(el) : null,
        value: value === undefined ? null : value,
        target: el ? S.describe(el) : null,
        tsOffsetMs: Math.max(0, Math.round(performance.now() - startedAt))
      },
      extra || {}
    );

    freshNodes = new Set();
    if (onStep) onStep(step);
    return step;
  }

  /**
   * If the element only just appeared, record that fact before acting on it.
   * Replay uses it to wait with a longer timeout, and it makes the async parts
   * of a recording obvious to a human reading the JSON.
   */
  function maybeEmitWaitFor(el) {
    if (!freshNodes.has(el)) return;
    emit(STEP.WAIT_FOR, el, null, { timeoutMs: 20000, reason: 'appeared-dynamically' });
  }

  /**
   * A date the user typed is usually one of two things: a fixed date like a
   * birthday, or "today". We can tell them apart, so we do: a value that equals
   * today becomes a step that re-computes on every replay, while every other
   * date stays literal.
   *
   * Other dates still get their offset recorded, so the popup can offer to make
   * them relative too without needing to re-record.
   */
  function dateExtras(el, value) {
    const info = global.FRSchema.inspectDate(value);
    if (!info) return null;

    const extras = { dateInfo: { format: info.format, offsetDays: info.offsetDays } };
    if (info.offsetDays === 0) {
      extras.dynamic = { base: 'today', offsetDays: 0, format: info.format, time: info.time || undefined };
    }
    return extras;
  }

  function flushPending() {
    if (!pending) return;
    const { el, value } = pending;
    pending = null;
    if (!el.isConnected) return;
    emit(STEP.FILL, el, value, dateExtras(el, value));
  }

  // -------------------------------------------------------------------------
  // Handlers
  // -------------------------------------------------------------------------

  function onInput(e) {
    const el = e.target;
    if (!el || el.nodeType !== 1) return;
    if (!isTextLike(el)) return; // range/checkbox/select settle on `change`

    if (pending && pending.el !== el) flushPending();
    pending = { el, value: el.value };
  }

  function onChange(e) {
    const el = e.target;
    if (!el || el.nodeType !== 1) return;

    if (pending && pending.el !== el) flushPending();

    if (el.tagName === 'SELECT') {
      pending = null;
      const value = el.multiple
        ? Array.from(el.selectedOptions).map((o) => o.value)
        : el.value;
      const text = el.multiple
        ? Array.from(el.selectedOptions).map((o) => o.text)
        : (el.selectedOptions[0] ? el.selectedOptions[0].text : '');
      emit(STEP.SELECT, el, value, { optionText: text });
      return;
    }

    if (el.type === 'checkbox') {
      pending = null;
      emit(STEP.CHECK, el, el.checked, { controlValue: el.value || null });
      return;
    }

    if (el.type === 'radio') {
      pending = null;
      emit(STEP.RADIO, el, el.value);
      return;
    }

    if (el.type === 'range' || el.type === 'file') {
      pending = null;
      if (el.type === 'file') {
        emit(STEP.FILL, el, null, { unsupported: 'file inputs cannot be replayed' });
      } else {
        emit(STEP.FILL, el, el.value);
      }
      return;
    }

    // Text-like: `change` is the natural end of the edit.
    if (isTextLike(el)) {
      pending = { el, value: el.value };
      flushPending();
    }
  }

  function onFocusOut(e) {
    if (pending && pending.el === e.target) flushPending();
  }

  function onClick(e) {
    const el = e.target;
    if (!el || el.nodeType !== 1) return;

    // Clicks that land on a form control (or the label wrapping one) are already
    // represented by the `change` step - recording both would double-toggle.
    const control = el.closest('input, select, textarea');
    if (control && !['submit', 'button', 'reset'].includes(control.type)) return;

    const label = el.closest('label');
    if (label && label.querySelector('input:not([type="submit"]):not([type="button"]), select, textarea')) return;

    const clickable = el.closest(CLICKABLE);
    if (!clickable) return;

    flushPending();
    maybeEmitWaitFor(clickable);
    emit(STEP.CLICK, clickable, null);
  }

  function onKeyDown(e) {
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    const el = e.target;
    if (!el || el.nodeType !== 1) return;
    if (!isTextLike(el) && el.tagName !== 'TEXTAREA') return;

    // Enter often submits or confirms an autocomplete, so it is a real step.
    flushPending();
    emit(STEP.KEY, el, e.key);
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Depth, not a boolean, so nested suspenders cannot resume each other early.
   * The sweeper drives the page with real clicks, and those events are
   * indistinguishable from a human's once they reach these handlers - the only
   * reliable way to keep them out of the recording is to stop listening.
   */
  let suspended = 0;

  const LISTENERS = [
    ['input', onInput],
    ['change', onChange],
    ['focusout', onFocusOut],
    ['click', onClick],
    ['keydown', onKeyDown]
  ].map(([type, fn]) => [type, (e) => { if (suspended === 0) fn(e); }]);

  function start(callback, options) {
    if (active) stop();
    const opts = options || {};

    active = true;
    onStep = callback;
    // When appending, continue the existing timeline rather than restarting at
    // zero, so "replay at original pacing" still sees increasing offsets.
    startedAt = performance.now() - (opts.tsBase || 0);
    seq = opts.seq || 0;
    pending = null;
    freshNodes = new Set();

    // Capture phase so we see events even if the page stops propagation.
    LISTENERS.forEach(([type, fn]) => document.addEventListener(type, fn, true));

    domObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          freshNodes.add(node);
          node.querySelectorAll('*').forEach((c) => freshNodes.add(c));
        }
      }
    });
    domObserver.observe(document.documentElement, { childList: true, subtree: true });

    if (opts.emitNavigate) {
      emit(STEP.NAVIGATE, null, location.href);
    }
    return true;
  }

  function stop() {
    if (!active) return false;
    flushPending();

    LISTENERS.forEach(([type, fn]) => document.removeEventListener(type, fn, true));
    if (domObserver) domObserver.disconnect();

    domObserver = null;
    active = false;
    onStep = null;
    return true;
  }

  /**
   * Stop recording events without ending the recording: the timeline, the step
   * ids and the pending coalesced edit all survive. Any in-flight typing is
   * flushed first, so a suspended sweep cannot merge into the step before it.
   */
  function suspend() {
    if (suspended === 0) flushPending();
    suspended += 1;
    return true;
  }

  function resume() {
    suspended = Math.max(0, suspended - 1);
    return suspended === 0;
  }

  global.FRRecorder = {
    start,
    stop,
    suspend,
    resume,
    isActive: () => active,
    isSuspended: () => suspended > 0,
    currentSeq: () => seq
  };
})(typeof self !== 'undefined' ? self : this);
