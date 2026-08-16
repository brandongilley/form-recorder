'use strict';

/**
 * Selector generation and resolution.
 *
 * The central idea: never bet on one selector. `describe(el)` returns a ranked
 * list of candidates; `resolve(target)` walks that list at replay time and uses
 * the first one that identifies exactly one element. When a page changes, the
 * good candidates rot one at a time instead of all at once, and the popup can
 * show which strategy actually won.
 */
(function (global) {
  const { GENERATED_ID, slug } = global.FRSchema;

  const CSS_ESCAPE = (s) => (global.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&'));

  // -------------------------------------------------------------------------
  // Accessible-name-ish helpers
  // -------------------------------------------------------------------------

  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  /** Label text for a form control: for=, wrapping <label>, aria-label, legend. */
  function labelTextFor(el) {
    if (!el || el.nodeType !== 1) return '';

    if (el.id) {
      const forLabel = document.querySelector(`label[for="${CSS_ESCAPE(el.id)}"]`);
      if (forLabel) return clean(stripRequiredMarker(forLabel));
    }

    const wrapping = el.closest('label');
    if (wrapping) return clean(stripRequiredMarker(wrapping));

    const ariaLabel = el.getAttribute && el.getAttribute('aria-label');
    if (ariaLabel) return clean(ariaLabel);

    const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((n) => clean(n.textContent))
        .join(' ');
      if (text) return clean(text);
    }

    if (el.placeholder) return clean(el.placeholder);
    return '';
  }

  /** Label text minus the "*" required marker and any nested control's own text. */
  function stripRequiredMarker(labelEl) {
    const copy = labelEl.cloneNode(true);
    copy.querySelectorAll('input, select, textarea, .req').forEach((n) => n.remove());
    return copy.textContent.replace(/\*/g, '');
  }

  /** Rough accessible name for clickable things (buttons, links, options, tabs). */
  function accessibleName(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);

    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map((id) => document.getElementById(id))
        .filter(Boolean).map((n) => clean(n.textContent)).join(' ');
      if (text) return clean(text);
    }

    if (el.tagName === 'INPUT' && (el.type === 'button' || el.type === 'submit')) return clean(el.value);
    const text = clean(el.textContent);
    if (text) return text;
    return clean(el.title || '');
  }

  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    switch (el.tagName) {
      case 'BUTTON': return 'button';
      case 'A': return el.hasAttribute('href') ? 'link' : '';
      case 'SUMMARY': return 'button';
      case 'LI': return el.closest('[role="listbox"]') ? 'option' : '';
      case 'INPUT':
        if (el.type === 'button' || el.type === 'submit' || el.type === 'reset') return 'button';
        return '';
      default: return '';
    }
  }

  /** Which logical section of the page the element lives in. */
  function sectionOf(el) {
    const panel = el.closest('[data-panel]');
    if (panel) return panel.dataset.panel;

    const tabpanel = el.closest('[role="tabpanel"]');
    if (tabpanel && tabpanel.id) return tabpanel.id.replace(/^panel-/, '');

    const section = el.closest('section[id], fieldset[id], form[id]');
    if (section) return section.id.replace(/^(panel|section|form)-/, '');

    return 'page';
  }

  const isGeneratedId = (id) => !id || GENERATED_ID.test(id);

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden) return false;
    if (el.closest('[hidden]')) return false;
    const rects = el.getClientRects();
    if (rects.length) return true;
    // A zero-rect element can still be a legitimately styled control (e.g. a
    // visually-hidden radio), so fall back to the computed style.
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden';
  }

  // -------------------------------------------------------------------------
  // Candidate generation
  // -------------------------------------------------------------------------

  /** CSS path from the nearest stably-identified ancestor, using :nth-of-type. */
  function structuralPath(el) {
    const parts = [];
    let node = el;

    while (node && node.nodeType === 1 && node !== document.body) {
      if (node !== el && node.id && !isGeneratedId(node.id)) {
        parts.unshift(`#${CSS_ESCAPE(node.id)}`);
        return parts.join(' > ');
      }

      const tag = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (!parent) { parts.unshift(tag); break; }

      const sameTag = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
      parts.unshift(sameTag.length > 1 ? `${tag}:nth-of-type(${sameTag.indexOf(node) + 1})` : tag);
      node = parent;
    }

    return parts.length ? `body > ${parts.join(' > ')}` : 'body';
  }

  const countMatches = (sel) => {
    try { return document.querySelectorAll(sel).length; } catch { return 0; }
  };

  /**
   * Ranked selector candidates for an element, best first.
   * Kinds: 'css' (a selector string), 'label' (label text -> control),
   * 'role' (role + accessible name).
   */
  function candidatesFor(el) {
    const out = [];
    const push = (kind, data) => out.push(Object.assign({ kind }, data));
    const tag = el.tagName.toLowerCase();

    // 1. explicit test hooks
    for (const attr of ['data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy']) {
      const v = el.getAttribute(attr);
      if (v) push('css', { sel: `[${attr}="${CSS_ESCAPE(v)}"]`, why: attr });
    }

    // 2. a human-authored id
    if (el.id && !isGeneratedId(el.id)) {
      push('css', { sel: `#${CSS_ESCAPE(el.id)}`, why: 'id' });
    }

    // 3. name, disambiguated by value for radios or by an enclosing form
    if (el.name) {
      const nameSel = `[name="${CSS_ESCAPE(el.name)}"]`;
      const isChoice = el.type === 'radio' || el.type === 'checkbox';

      if (isChoice && el.value) {
        push('css', { sel: `${nameSel}[value="${CSS_ESCAPE(el.value)}"]`, why: 'name+value' });
      }
      if (countMatches(nameSel) === 1) {
        push('css', { sel: nameSel, why: 'name' });
      } else {
        const form = el.closest('form[id]');
        const scoped = form ? `#${CSS_ESCAPE(form.id)} ${nameSel}` : null;
        if (scoped && countMatches(scoped) === 1) push('css', { sel: scoped, why: 'form-scoped name' });
      }
    }

    // 4. label association - the workhorse when ids are generated and names absent
    const label = labelTextFor(el);
    if (label) {
      push('label', { text: label, tag, inputType: el.type || null, why: 'label text' });
    }

    // 5. aria-label as a direct attribute selector
    const aria = el.getAttribute('aria-label');
    if (aria) push('css', { sel: `${tag}[aria-label="${CSS_ESCAPE(aria)}"]`, why: 'aria-label' });

    // 6. role + accessible name, for buttons/links/options with no other hook
    const role = roleOf(el);
    const accName = accessibleName(el);
    if (role && accName && accName.length <= 80) {
      push('role', { role, name: accName, tag, why: 'role+name' });
    }

    // 7. position within a list. For an autocomplete suggestion the text is a
    // function of the query, so "the second result" survives a data-driven
    // replay that searches for something else entirely, where the name cannot.
    const list = el.closest('[role="listbox"], [role="menu"], ul, ol, tbody');
    if (list && (role === 'option' || role === 'menuitem' || el.tagName === 'LI' || el.tagName === 'TR')) {
      const containerSel =
        list.id && !isGeneratedId(list.id) ? `#${CSS_ESCAPE(list.id)}` : structuralPath(list);
      const siblings = Array.from(list.children).filter((c) => c.tagName === el.tagName);
      const index = siblings.indexOf(el);
      if (index >= 0 && countMatches(containerSel) === 1) {
        push('index', { container: containerSel, index, tag, why: 'position in list' });
      }
    }

    // 8. placeholder
    if (el.placeholder) {
      push('css', { sel: `${tag}[placeholder="${CSS_ESCAPE(el.placeholder)}"]`, why: 'placeholder' });
    }

    // 9. last resort
    push('css', { sel: structuralPath(el), why: 'structural path' });

    // Drop candidates that already fail to find the element we are describing.
    return out.filter((c) => {
      const found = matchAll(c);
      return found.includes(el);
    });
  }

  /** Everything a step needs to find its element again, plus human context. */
  function describe(el) {
    return {
      candidates: candidatesFor(el),
      tag: el.tagName.toLowerCase(),
      inputType: el.type || null,
      name: el.name || null,
      label: labelTextFor(el) || accessibleName(el) || null,
      text: clean(el.textContent).slice(0, 80) || null,
      panel: sectionOf(el)
    };
  }

  /** `panel.name` or `panel.labelSlug` - the join key for data-driven replay. */
  function fieldKeyFor(el) {
    const panel = sectionOf(el);
    const base = el.name || slug(labelTextFor(el)) || (el.id && !isGeneratedId(el.id) ? el.id : '');
    if (!base) return null;

    // Several checkboxes sharing a name are independent booleans, so they need
    // distinct keys. Radios share a name on purpose - the value picks the option -
    // so the group name is the right key for them.
    if (el.type === 'checkbox' && el.name) {
      const siblings = document.querySelectorAll(
        `input[type="checkbox"][name="${CSS_ESCAPE(el.name)}"]`
      );
      if (siblings.length > 1 && el.value) return `${panel}.${base}.${slug(el.value) || el.value}`;
    }

    return `${panel}.${base}`;
  }

  // -------------------------------------------------------------------------
  // Resolution
  // -------------------------------------------------------------------------

  /** All elements a single candidate matches right now. */
  function matchAll(candidate) {
    try {
      if (candidate.kind === 'css') {
        return Array.from(document.querySelectorAll(candidate.sel));
      }

      if (candidate.kind === 'label') {
        const wanted = candidate.text.toLowerCase();
        const hits = [];

        const CONTROLS = 'input, select, textarea';
        document.querySelectorAll('label').forEach((lab) => {
          if (clean(stripRequiredMarker(lab)).toLowerCase() !== wanted) return;

          // for= first, then a wrapped control, then the nearest control in the
          // label's own container. The last one matters: when a page is
          // restructured the `for` target is the first thing to go stale, but
          // the label still sits next to the field it names.
          const control =
            (lab.htmlFor && document.getElementById(lab.htmlFor)) ||
            lab.querySelector(CONTROLS) ||
            (lab.parentElement && lab.parentElement.querySelector(CONTROLS));

          if (control && !hits.includes(control)) hits.push(control);
        });

        // aria-label / placeholder controls have no <label> element at all.
        document.querySelectorAll('input, select, textarea').forEach((c) => {
          if (hits.includes(c)) return;
          const own = (c.getAttribute('aria-label') || c.placeholder || '').toLowerCase();
          if (own && clean(own) === wanted) hits.push(c);
        });

        return hits.filter((c) => {
          if (candidate.tag && c.tagName.toLowerCase() !== candidate.tag) return false;
          if (candidate.inputType && c.type && c.type !== candidate.inputType) return false;
          return true;
        });
      }

      if (candidate.kind === 'index') {
        const container = document.querySelector(candidate.container);
        if (!container) return [];
        const siblings = Array.from(container.children)
          .filter((c) => c.tagName.toLowerCase() === candidate.tag);
        const hit = siblings[candidate.index];
        return hit ? [hit] : [];
      }

      if (candidate.kind === 'role') {
        const wanted = candidate.name.toLowerCase();
        const pool = document.querySelectorAll(
          `[role="${CSS_ESCAPE(candidate.role)}"], button, a[href], summary, input[type="button"], input[type="submit"], li`
        );
        return Array.from(pool).filter(
          (n) => roleOf(n) === candidate.role && accessibleName(n).toLowerCase() === wanted
        );
      }
    } catch {
      return [];
    }
    return [];
  }

  /**
   * One resolution attempt. Returns { el, candidate } or null.
   * Visibility is a tiebreaker, never a requirement - a step may legitimately
   * target a control in a panel that a later step will reveal.
   */
  function tryResolve(target) {
    for (const candidate of target.candidates || []) {
      const matches = matchAll(candidate);
      if (matches.length === 1) return { el: matches[0], candidate };

      if (matches.length > 1) {
        const visible = matches.filter(isVisible);
        if (visible.length === 1) return { el: visible[0], candidate, note: 'disambiguated by visibility' };
      }
    }
    return null;
  }

  /** Resolves as soon as possible, waking on DOM mutations, giving up at `timeout`. */
  function resolve(target, options) {
    const opts = options || {};
    const timeout = opts.timeout == null ? 10000 : opts.timeout;

    return new Promise((done) => {
      const immediate = tryResolve(target);
      if (immediate) { done(immediate); return; }

      let finished = false;
      const finish = (result) => {
        if (finished) return;
        finished = true;
        observer.disconnect();
        clearInterval(ticker);
        clearTimeout(timer);
        done(result);
      };

      const attempt = () => {
        const hit = tryResolve(target);
        if (hit) finish(hit);
      };

      const observer = new MutationObserver(attempt);
      observer.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ['hidden', 'id', 'name', 'class', 'value', 'aria-label', 'disabled']
      });

      // Belt and braces: mutations cover almost everything, the poll covers the rest.
      const ticker = setInterval(attempt, 150);
      const timer = setTimeout(() => finish(null), timeout);
    });
  }

  /**
   * What an element "says", for category routing. Selects report their visible
   * option text as well as the value, because a category is far more likely to
   * be written the way a human reads it than the way the markup stores it.
   */
  function readValue(el) {
    if (!el) return { value: '', text: '' };

    const tag = el.tagName;
    if (tag === 'SELECT') {
      const opt = el.selectedOptions && el.selectedOptions[0];
      return { value: el.value || '', text: opt ? clean(opt.text) : '' };
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (el.type === 'checkbox' || el.type === 'radio') {
        return { value: el.checked ? (el.value || 'on') : '', text: el.checked ? labelTextFor(el) : '' };
      }
      return { value: el.value || '', text: '' };
    }
    return { value: clean(el.textContent), text: clean(el.textContent) };
  }

  global.FRSelector = {
    describe,
    readValue,
    fieldKeyFor,
    resolve,
    tryResolve,
    matchAll,
    labelTextFor,
    accessibleName,
    sectionOf,
    isVisible,
    isGeneratedId
  };
})(typeof self !== 'undefined' ? self : this);
