'use strict';

/**
 * Development harness.
 *
 * Loads the extension's engines straight into the page so the selector,
 * recorder and player can be exercised in a normal tab, with no unpacked
 * extension involved. That covers the parts most likely to be wrong; the
 * message-passing shell still has to be tested by loading the extension.
 *
 * Usage from the console:
 *
 *   await FRHarness.load()
 *   await FRHarness.recordFullPass('onboarding-full-pass.json')
 *   location.reload()
 *   await FRHarness.load(); await FRHarness.replay('onboarding-full-pass.json')
 *   await FRHarness.replay('onboarding-full-pass.json', { row: {...} })
 */
(function (global) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const ENGINE_FILES = [
    '/ext/lib/schema.js',
    '/ext/content/selector.js',
    '/ext/content/picker.js',
    '/ext/content/recorder.js',
    '/ext/content/player.js'
  ];

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = `${src}?t=${Date.now()}`; // always the file on disk, never a cached copy
      s.onload = resolve;
      s.onerror = () => reject(new Error(`Could not load ${src}`));
      document.head.appendChild(s);
    });
  }

  async function load() {
    for (const f of ENGINE_FILES) await loadScript(f);
    return { schema: !!global.FRSchema, selector: !!global.FRSelector, recorder: !!global.FRRecorder, player: !!global.FRPlayer };
  }

  // -------------------------------------------------------------------------
  // Interaction helpers that produce the same events a person would
  // -------------------------------------------------------------------------

  const $ = (sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`Harness: no element matching ${sel}`);
    return el;
  };

  async function type(sel, value) {
    const el = $(sel);
    el.focus();
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
    await sleep(15);
  }

  async function choose(sel, value) {
    const el = $(sel);
    el.focus();
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(15);
  }

  async function click(sel) {
    $(sel).click();
    await sleep(30);
  }

  async function goToTab(name) {
    await click(`#tab-${name}`);
    await sleep(30);
  }

  /** Wait for the employer suggestion list, then click the nth suggestion. */
  async function pickSuggestion(index, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(100);
      const list = document.getElementById('employerResults');
      if (!list.hidden && list.children.length > index) {
        list.children[index].click();
        await sleep(150);
        return true;
      }
    }
    throw new Error('Harness: employer suggestions never appeared');
  }

  async function waitForSubmit(timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(100);
      if (!document.getElementById('receipt').hidden) {
        return { ok: true, confirmationId: document.getElementById('confirmationId').textContent };
      }
      if (!document.getElementById('errorBox').hidden) {
        return { ok: false, errors: [...document.querySelectorAll('#errorList li')].map((l) => l.textContent) };
      }
    }
    return { ok: false, errors: ['timed out waiting for submit'] };
  }

  // -------------------------------------------------------------------------
  // Scripted full pass through all ten tabs
  // -------------------------------------------------------------------------

  async function fillEverything() {
    await click('input[name="title"][value="dr"]');
    await type('#firstName', 'Jane');
    await type('#middleName', 'Q');
    await type('#lastName', 'Doe');
    await type('#dob', '1988-04-12');
    await choose('#maritalStatus', 'married');
    await type('#dependents', '2');

    await goToTab('contact');
    await type('#email', 'jane.doe@example.com');
    await type('#ctl-2264', '(555) 212-8899');
    await click('input[name="contactPref"][value="email"]');
    await click('input[name="contactPref"][value="sms"]');
    await type('#notes', 'Prefer contact after 5pm.');

    await goToTab('employer');
    await type('#employerSearch', 'fabrikam');
    await pickSuggestion(1);

    await goToTab('employment');
    await click('input[name="status"][value="self-employed"]');
    await type('#yearsAtEmployer', '6');
    await type('#jobTitle', 'Principal Engineer');
    await type('#businessName', 'Doe Consulting LLC');
    await choose('#businessType', 'llc');
    await type('#yearsTrading', '4');

    await goToTab('income');
    await type('#annualSalary', '185000');
    await type('#ctl-8471', '22000');
    await choose('#payFrequency', 'biweekly');
    const risk = $('#riskTolerance');
    risk.value = '75';
    risk.dispatchEvent(new Event('input', { bubbles: true }));
    risk.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(20);
    await click('#otherIncome');
    await type('#otherIncomeSource', 'Rental property');

    await goToTab('address');
    await type('#line1', '400 Cedar Street');
    await type('#line2', 'Unit 12');
    await choose('#country', 'US');
    await sleep(50);
    await choose('#state', 'WA');
    await type('#city', 'Seattle');
    await type('#postalCode', '98101');
    await click('#sameAsBilling');

    await goToTab('assets');
    await choose('[name="assetType0"]', 'property');
    await type('[name="assetValue0"]', '650000');
    await type('[name="assetDesc0"]', 'Primary residence');
    await click('#ctl-5518');
    await sleep(60);
    await choose('[name="assetType1"]', 'vehicle');
    await type('[name="assetValue1"]', '31000');
    await type('[name="assetDesc1"]', '2021 pickup');

    await goToTab('insurance');
    await click('#hasLife');
    await type('#lifeProvider', 'Woodgrove Mutual');
    await type('#lifeCoverage', '500000');
    await click('#hasHealth');
    await choose('#healthPlan', 'gold');
    const riders = $('#riders');
    [...riders.options].forEach((o) => { o.selected = ['critical', 'dental'].includes(o.value); });
    riders.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(20);

    await goToTab('prefs');
    await click('input[name="contactTime"][value="evening"]');
    await click('#newsletter');
    await type('#availFrom', '2026-09-01');
    await type('#availTo', '2026-12-31');
    await type('#ctl-3390', 'No additional comments.');

    await goToTab('review');
    await click('#consent');
    await click('#submitBtn');
    return waitForSubmit();
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  async function recordFullPass(filename) {
    const recording = FRSchema.emptyRecording(location.href);
    recording.name = 'onboarding full pass';

    FRRecorder.start((step) => recording.steps.push(step));
    const submit = await fillEverything();
    FRRecorder.stop();

    global.__recording = recording;
    let saved = null;
    if (filename) saved = await save(filename, recording);

    return { steps: recording.steps.length, submit, saved };
  }

  /**
   * Start recording into an existing recording, the way the service worker's
   * "Append" button does: continue the step-id sequence and the timeline.
   * Returns a stop() that resolves with the extended recording.
   */
  function appendTo(recording) {
    const highestSeq = (recording.steps || []).reduce((max, s) => {
      const m = /^s(\d+)$/.exec(s.id || '');
      return m ? Math.max(max, +m[1]) : max;
    }, 0);
    const steps = recording.steps || [];
    const tsBase = steps.length ? (steps[steps.length - 1].tsOffsetMs || 0) : 0;
    const startedAtCount = steps.length;

    FRRecorder.start((step) => recording.steps.push(step), { seq: highestSeq, tsBase });

    return {
      startedAtCount,
      stop() {
        FRRecorder.stop();
        return recording;
      }
    };
  }

  async function save(name, obj) {
    const res = await fetch(`/api/dev/write?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(obj)
    });
    return res.json();
  }

  async function loadRecording(name) {
    const res = await fetch(`/api/dev/read?name=${encodeURIComponent(name)}`);
    const body = await res.json();
    if (!body.ok) throw new Error(body.error);
    return body.content;
  }

  /** Replay a saved recording, optionally with a data row, and report the submission. */
  async function replay(name, options) {
    const opts = options || {};
    const recording = typeof name === 'string' ? await loadRecording(name) : name;

    const progress = [];
    const result = await FRPlayer.run(recording, Object.assign({
      highlight: false,
      onProgress: (info) => { if (info.phase === 'failed') progress.push(info); }
    }, opts));

    const submitted = !document.getElementById('receipt').hidden
      ? { ok: true, confirmationId: document.getElementById('confirmationId').textContent }
      : { ok: false, errors: [...document.querySelectorAll('#errorList li')].map((l) => l.textContent) };

    const matchedBy = {};
    (result.results || []).forEach((r) => { if (r.matchedBy) matchedBy[r.matchedBy] = (matchedBy[r.matchedBy] || 0) + 1; });

    return {
      ok: result.ok,
      completed: `${result.completed}/${result.total}`,
      durationMs: result.durationMs,
      error: result.error || null,
      failedStep: result.failedStep ? FRSchema.humanStep(result.failedStep) : null,
      matchedBy,
      overridden: (result.results || []).filter((r) => r.fromData).length,
      submitted
    };
  }

  global.FRHarness = {
    load, save, loadRecording, recordFullPass, replay, fillEverything, appendTo,
    helpers: { type, choose, click, goToTab, pickSuggestion, waitForSubmit, sleep }
  };
})(window);
