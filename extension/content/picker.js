'use strict';

/**
 * Click-to-choose an element on the page.
 *
 * Used to nominate the field whose value decides which recording an auto replay
 * should run. Typing a CSS selector would work, but the whole point of the
 * selector engine is that you should not have to.
 */
(function (global) {
  // Injecting over a live copy would strand the running picker's listeners on
  // an object nothing can stop any more.
  if (global.FRPicker) return;

  const S = global.FRSelector;

  let active = false;
  let onPick = null;
  let box = null;
  let hint = null;
  let hovered = null;

  const OUTLINE_ID = '__fr_picker_outline';
  const HINT_ID = '__fr_picker_hint';

  function makeChrome() {
    box = document.createElement('div');
    box.id = OUTLINE_ID;
    Object.assign(box.style, {
      position: 'fixed',
      pointerEvents: 'none',
      zIndex: '2147483646',
      border: '2px solid #2f6fed',
      background: 'rgba(47,111,237,.12)',
      borderRadius: '2px',
      transition: 'all .04s linear',
      display: 'none'
    });

    hint = document.createElement('div');
    hint.id = HINT_ID;
    Object.assign(hint.style, {
      position: 'fixed',
      zIndex: '2147483647',
      left: '50%',
      top: '12px',
      transform: 'translateX(-50%)',
      pointerEvents: 'none',
      background: '#1c2430',
      color: '#fff',
      font: '500 12px/1.4 -apple-system, "Segoe UI", Roboto, sans-serif',
      padding: '7px 13px',
      borderRadius: '5px',
      boxShadow: '0 4px 14px rgba(0,0,0,.28)',
      whiteSpace: 'nowrap'
    });
    hint.textContent = 'Click the field that decides the category — Esc to cancel';

    document.documentElement.append(box, hint);
  }

  function removeChrome() {
    box && box.remove();
    hint && hint.remove();
    box = hint = null;
  }

  function highlight(el) {
    if (!box || !el) return;
    const r = el.getBoundingClientRect();
    Object.assign(box.style, {
      display: 'block',
      left: `${r.left}px`,
      top: `${r.top}px`,
      width: `${r.width}px`,
      height: `${r.height}px`
    });
  }

  function onMove(e) {
    const el = e.target;
    if (!el || el.nodeType !== 1) return;
    if (el.id === OUTLINE_ID || el.id === HINT_ID) return;

    hovered = el;
    highlight(el);

    const read = S.readValue(el);
    const shown = (read.text || read.value || '').slice(0, 40);
    hint.textContent = shown
      ? `${el.tagName.toLowerCase()} — reads "${shown}"  ·  click to use, Esc to cancel`
      : 'Click the field that decides the category — Esc to cancel';
  }

  /** Kill an event dead: no page handler, no default action. */
  function suppress(e) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  /**
   * The whole mouse sequence has to be swallowed, not just one event of it.
   * Choosing a tab button or a submit button must not also press it, and
   * tearing down on mousedown would leave the following click to reach the page.
   */
  function onMouseDown(e) {
    if (!active) return;
    hovered = e.target;
    suppress(e);
  }

  function onMouseUp(e) {
    if (!active) return;
    suppress(e);
  }

  function onClick(e) {
    if (!active) return;
    suppress(e);

    const el = hovered || e.target;
    const described = S.describe(el);
    const result = {
      target: described,
      read: S.readValue(el),
      label: described.label || described.text || el.tagName.toLowerCase()
    };

    stop();
    if (onPick) onPick(result);
  }

  function onKey(e) {
    if (!active) return;
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    stop();
    if (onPick) onPick(null);
  }

  const LISTENERS = [
    ['mousemove', onMove],
    ['mousedown', onMouseDown],
    ['mouseup', onMouseUp],
    ['click', onClick],
    ['dblclick', onMouseUp],
    ['contextmenu', onMouseUp],
    ['keydown', onKey]
  ];

  function start(callback) {
    if (active) stop();
    active = true;
    onPick = callback;
    hovered = null;

    makeChrome();
    LISTENERS.forEach(([type, fn]) => document.addEventListener(type, fn, true));
    return true;
  }

  function stop() {
    if (!active) return false;
    active = false;
    LISTENERS.forEach(([type, fn]) => document.removeEventListener(type, fn, true));
    removeChrome();
    return true;
  }

  /** Resolve a stored probe target and report what it currently says. */
  async function readProbe(target, timeoutMs) {
    const hit = await S.resolve(target, { timeout: timeoutMs == null ? 4000 : timeoutMs });
    if (!hit) return { ok: false, error: 'The category field was not found on this page.' };

    const read = S.readValue(hit.el);
    return {
      ok: true,
      value: read.text || read.value,
      raw: read,
      matchedBy: hit.candidate.why
    };
  }

  global.FRPicker = { start, stop, isActive: () => active, readProbe };
})(typeof self !== 'undefined' ? self : this);
