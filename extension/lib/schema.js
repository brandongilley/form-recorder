'use strict';

/**
 * Recording format + small shared helpers.
 *
 * Written as a UMD-ish global so the same file works in a content script
 * (`self` === window), in the MV3 service worker (via importScripts), and in
 * the popup (via a <script> tag).
 */
(function (global) {
  const SCHEMA_VERSION = 1;

  /** Step types the recorder emits and the player understands. */
  const STEP = {
    FILL: 'fill',        // text/number/date/textarea/range -> value
    SELECT: 'select',    // <select> -> value (string, or array when multiple)
    CHECK: 'check',      // checkbox -> boolean
    RADIO: 'radio',      // radio group -> value of the chosen option
    CLICK: 'click',      // button/link/tab/listbox option
    KEY: 'key',          // a notable key press (Enter, Escape)
    WAIT_FOR: 'waitFor', // target appeared dynamically; wait for it before continuing
    NAVIGATE: 'navigate' // the page navigated during recording
  };

  /** Step types whose value can be overridden by a data file. */
  const PARAMETERIZABLE = new Set([STEP.FILL, STEP.SELECT, STEP.CHECK, STEP.RADIO]);

  /** ids that look machine-generated and will not survive a reload. */
  const GENERATED_ID = /(\d{4,})|^:r[0-9a-z]+|^mui-|^radix-|^headlessui-|^react-aria|^:\w/i;

  /** "Mobile phone" -> "mobilePhone". Used to build fieldKeys from label text. */
  function slug(text) {
    const words = String(text || '')
      .replace(/[‘’'"]/g, '')
      .replace(/\(.*?\)/g, ' ')
      .replace(/[^a-zA-Z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!words.length) return '';
    return words
      .map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase()))
      .join('');
  }

  // -------------------------------------------------------------------------
  // Dates that should move with the calendar
  // -------------------------------------------------------------------------

  const pad = (n) => String(n).padStart(2, '0');

  /**
   * Date shapes we can take apart and rebuild. Anything not listed here stays a
   * literal string - guessing at an ambiguous format (is 03/04 March or April?)
   * would silently submit the wrong date.
   */
  const DATE_FORMATS = [
    {
      id: 'iso',                                    // <input type="date">
      re: /^(\d{4})-(\d{2})-(\d{2})$/,
      parse: (m) => ({ y: +m[1], mo: +m[2], d: +m[3] }),
      render: (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    },
    {
      id: 'iso-datetime',                           // <input type="datetime-local">
      re: /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(:\d{2})?$/,
      parse: (m) => ({ y: +m[1], mo: +m[2], d: +m[3], time: `${m[4]}:${m[5]}` }),
      render: (d, info) =>
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${info.time || '00:00'}`
    },
    // Padded before unpadded: 08/15/2026 must be recognised as the padded form,
    // or it would come back out of a replay as 8/15/2026.
    {
      id: 'us-slash-padded',                        // 03/04/2026
      re: /^(\d{2})\/(\d{2})\/(\d{4})$/,
      parse: (m) => ({ y: +m[3], mo: +m[1], d: +m[2] }),
      render: (d) => `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}`
    },
    {
      id: 'us-slash',                               // 3/4/2026 in a text input
      re: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/,
      parse: (m) => ({ y: +m[3], mo: +m[1], d: +m[2] }),
      render: (d) => `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`
    }
  ];

  /** Local midnight today. Local, not UTC - a UTC day boundary is off by one for most of the world. */
  function todayLocal() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }

  /**
   * Recognise a date string and say how far it is from today, in days.
   * Returns null when the value is not a date we are willing to rebuild.
   */
  function inspectDate(value) {
    if (typeof value !== 'string' || !value) return null;

    for (const fmt of DATE_FORMATS) {
      const m = fmt.re.exec(value.trim());
      if (!m) continue;

      const parts = fmt.parse(m);
      const asDate = new Date(parts.y, parts.mo - 1, parts.d);
      // Reject impossible dates that the regex happily accepted (02/31/2026).
      if (asDate.getFullYear() !== parts.y || asDate.getMonth() !== parts.mo - 1 || asDate.getDate() !== parts.d) {
        return null;
      }

      const offsetDays = Math.round((asDate - todayLocal()) / 86400000);
      return { format: fmt.id, offsetDays, time: parts.time || null };
    }
    return null;
  }

  /** Rebuild a date string for today (plus an offset) in the recorded format. */
  function renderDate(dynamic, now) {
    const fmt = DATE_FORMATS.find((f) => f.id === dynamic.format);
    if (!fmt) return null;

    const base = now
      ? new Date(now.getFullYear(), now.getMonth(), now.getDate())
      : todayLocal();
    base.setDate(base.getDate() + (dynamic.offsetDays || 0));

    return fmt.render(base, dynamic);
  }

  const describeDynamic = (dyn) => {
    const n = dyn.offsetDays || 0;
    if (n === 0) return 'today';
    if (n === 1) return 'tomorrow';
    if (n === -1) return 'yesterday';
    return n > 0 ? `today +${n}d` : `today ${n}d`;
  };

  /** Steps holding a recognised date, for the popup's dynamic-date controls. */
  function dateSteps(rec) {
    return (rec.steps || [])
      .filter((s) => s.type === STEP.FILL && s.dateInfo)
      .map((s) => ({
        id: s.id,
        fieldKey: s.fieldKey,
        label: (s.target && s.target.label) || s.fieldKey,
        value: s.value,
        offsetDays: s.dateInfo.offsetDays,
        format: s.dateInfo.format,
        dynamic: !!s.dynamic
      }));
  }

  // -------------------------------------------------------------------------
  // Categories — routing a replay by what the page says
  // -------------------------------------------------------------------------

  /** Compare loosely: nobody types a category the same way twice. */
  const normCategory = (s) => String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' ');

  const MATCH_MODES = {
    exact: 'equals the category',
    contains: 'contains the category',
    startsWith: 'starts with the category'
  };

  /**
   * Does a value read off the page select this category?
   * `value` is what the probe field says, `category` is the recording's label.
   */
  function matchCategory(value, category, mode) {
    const v = normCategory(value);
    const c = normCategory(category);
    if (!v || !c) return false;

    switch (mode) {
      case 'contains': return v.includes(c);
      case 'startsWith': return v.startsWith(c);
      default: return v === c;
    }
  }

  /**
   * Choose the recording a page value routes to.
   * `entries` are library rows carrying a `category`. Under `contains` several
   * categories can match at once, so the most specific (longest) wins —
   * otherwise "auto" would beat "auto renewal" on ordering alone.
   */
  function routeToRecording(value, entries, mode) {
    const candidates = (entries || [])
      .filter((e) => e.category && matchCategory(value, e.category, mode))
      .sort((a, b) => normCategory(b.category).length - normCategory(a.category).length);

    if (!candidates.length) return { ok: false, matches: [] };

    const best = normCategory(candidates[0].category);
    const tied = candidates.filter((e) => normCategory(e.category) === best);

    return { ok: true, entry: tied[0], matches: candidates, ambiguous: tied.length > 1, tied };
  }

  /** Distinct categories in the library, for the popup's summary and errors. */
  const knownCategories = (entries) =>
    [...new Set((entries || []).map((e) => e.category).filter(Boolean))].sort();

  function emptyRecording(startUrl) {
    return {
      version: SCHEMA_VERSION,
      name: `recording ${new Date().toISOString().slice(0, 19).replace('T', ' ')}`,
      category: '',
      recordedAt: new Date().toISOString(),
      startUrl: startUrl || '',
      steps: []
    };
  }

  /**
   * Validates a parsed recording. Returns { ok, errors[] } rather than throwing,
   * so the popup can show the user what is wrong with the file they loaded.
   */
  function validateRecording(rec) {
    const errors = [];
    if (!rec || typeof rec !== 'object') return { ok: false, errors: ['Not a JSON object.'] };
    if (rec.version !== SCHEMA_VERSION) errors.push(`Expected version ${SCHEMA_VERSION}, got ${rec.version}.`);
    if (!Array.isArray(rec.steps)) {
      errors.push('Missing a "steps" array.');
      return { ok: false, errors };
    }

    const known = new Set(Object.values(STEP));
    rec.steps.forEach((s, i) => {
      if (!s || typeof s !== 'object') { errors.push(`Step ${i} is not an object.`); return; }
      if (!known.has(s.type)) errors.push(`Step ${i} has unknown type "${s.type}".`);
      if (!s.target || !Array.isArray(s.target.candidates) || !s.target.candidates.length) {
        errors.push(`Step ${i} (${s.type}) has no selector candidates.`);
      }
    });

    return { ok: errors.length === 0, errors };
  }

  /** All fieldKeys a data file could override, in recording order, de-duplicated. */
  function parameterKeys(rec) {
    const seen = new Set();
    const keys = [];
    (rec.steps || []).forEach((s) => {
      if (!PARAMETERIZABLE.has(s.type) || !s.fieldKey) return;
      if (seen.has(s.fieldKey)) return;
      seen.add(s.fieldKey);
      keys.push({ key: s.fieldKey, type: s.type, label: s.target && s.target.label, example: s.value });
    });
    return keys;
  }

  /** A data file is either one row object or an array of them. Always return rows. */
  function normalizeData(data) {
    if (data == null) return [];
    if (Array.isArray(data)) return data.filter((r) => r && typeof r === 'object');
    if (typeof data === 'object') return [data];
    return [];
  }

  /** Data keys that match no step - almost always a typo worth surfacing. */
  function unknownDataKeys(rec, row) {
    const known = new Set(parameterKeys(rec).map((k) => k.key));
    return Object.keys(row || {}).filter((k) => !known.has(k));
  }

  const humanStep = (s) => {
    const label = (s.target && (s.target.label || s.target.text)) || s.fieldKey || '(unknown)';
    switch (s.type) {
      case STEP.FILL:
        return s.dynamic
          ? `Fill "${label}" with ${describeDynamic(s.dynamic)}'s date`
          : `Fill "${label}" with ${JSON.stringify(s.value)}`;
      case STEP.SELECT: return `Select ${JSON.stringify(s.value)} in "${label}"`;
      case STEP.CHECK: return `${s.value ? 'Check' : 'Uncheck'} "${label}"`;
      case STEP.RADIO: return `Choose ${JSON.stringify(s.value)} for "${label}"`;
      case STEP.CLICK: return `Click "${label}"`;
      case STEP.KEY: return `Press ${s.value} in "${label}"`;
      case STEP.WAIT_FOR: return `Wait for "${label}"`;
      case STEP.NAVIGATE: return `Navigate to ${s.value}`;
      default: return `${s.type} ${label}`;
    }
  };

  global.FRSchema = {
    SCHEMA_VERSION,
    STEP,
    PARAMETERIZABLE,
    GENERATED_ID,
    slug,
    emptyRecording,
    validateRecording,
    parameterKeys,
    normalizeData,
    unknownDataKeys,
    humanStep,
    inspectDate,
    renderDate,
    describeDynamic,
    dateSteps,
    todayLocal,
    MATCH_MODES,
    normCategory,
    matchCategory,
    routeToRecording,
    knownCategories
  };
})(typeof self !== 'undefined' ? self : this);
