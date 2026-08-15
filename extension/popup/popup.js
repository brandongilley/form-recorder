'use strict';

/**
 * The popup is a thin view over the service worker's state. It holds nothing
 * itself, because it is destroyed every time it closes.
 */

const $ = (id) => document.getElementById(id);
const send = (cmd, extra) => chrome.runtime.sendMessage(Object.assign({ cmd }, extra || {}));

let view = null;

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function stepDescription(step) {
  return FRSchema.humanStep(step);
}

function renderSteps(recording, progress, lastResult, state) {
  const list = $('stepList');
  list.innerHTML = '';
  if (!recording) return;

  const currentIndex = progress && progress.phase === 'step' ? progress.index : -1;
  const failedIndex = lastResult && !lastResult.ok ? lastResult.failedIndex : -1;
  const appendMark = state.appending ? state.appendedFrom : -1;

  recording.steps.forEach((step, i) => {
    // Show where this append session started, so it is obvious what is new.
    if (i === appendMark) {
      const sep = document.createElement('li');
      sep.className = 'sep';
      sep.textContent = 'appended below';
      list.appendChild(sep);
    }

    const li = document.createElement('li');
    if (i === currentIndex) li.className = 'current';
    if (i === failedIndex) li.className = 'failed';

    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = String(i + 1);

    const t = document.createElement('span');
    t.className = `t ${step.type}`;
    t.textContent = step.type;

    const d = document.createElement('span');
    d.className = 'd';
    d.textContent = stepDescription(step);

    if (step.fieldKey) {
      const via = document.createElement('span');
      via.className = 'via';
      via.textContent = ` · ${step.fieldKey}`;
      d.appendChild(via);
    }

    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '✕';
    del.title = 'Delete this step';
    del.disabled = state.mode === 'replaying';
    del.addEventListener('click', async () => {
      await send('delete-step', { stepId: step.id });
      refresh();
    });

    li.append(n, t, d, del);
    list.appendChild(li);
  });

  if (appendMark >= 0 && appendMark >= recording.steps.length) {
    const sep = document.createElement('li');
    sep.className = 'sep';
    sep.textContent = 'recording — new steps appear here';
    list.appendChild(sep);
  }

  if (currentIndex >= 0) {
    list.children[currentIndex]?.scrollIntoView({ block: 'nearest' });
  }
}

function renderLibrary(state) {
  const picker = $('libPicker');
  const previous = picker.value;
  picker.innerHTML = '';

  const none = document.createElement('option');
  none.value = '';
  none.textContent = state.library.length ? '— select a recording —' : '— nothing saved yet —';
  picker.appendChild(none);

  state.library.forEach((entry) => {
    const opt = document.createElement('option');
    opt.value = entry.id;
    const when = new Date(entry.savedAt).toLocaleDateString();
    opt.textContent = `${entry.name}  (${entry.stepCount} steps, ${when})`;
    picker.appendChild(opt);
  });

  picker.value = state.activeRecordingId || '';
  // Keep an in-progress choice if the periodic refresh lands mid-interaction.
  if (!picker.value && previous) picker.value = previous;

  $('libCount').textContent = `${state.library.length} saved`;
  $('btnDelete').disabled = !state.activeRecordingId;
}

function renderDates(state) {
  const block = $('datesBlock');
  const rec = state.recording;

  if (!rec) { block.hidden = true; return; }

  const dates = FRSchema.dateSteps(rec);
  if (!dates.length) { block.hidden = true; return; }

  block.hidden = false;
  const dynamicCount = dates.filter((d) => d.dynamic).length;
  $('dateCount').textContent = `${dynamicCount} of ${dates.length} dynamic`;

  const list = $('dateList');
  list.innerHTML = '';

  dates.forEach((d) => {
    const li = document.createElement('li');

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = d.dynamic;
    cb.id = `dyn-${d.id}`;
    cb.addEventListener('change', async () => {
      await send('set-step-dynamic', { stepId: d.id, on: cb.checked });
      refresh();
    });

    const label = document.createElement('label');
    label.className = 'dlabel';
    label.htmlFor = cb.id;
    label.textContent = d.label || d.fieldKey;

    const val = document.createElement('span');
    val.className = `dval${d.dynamic ? ' dyn' : ''}`;
    val.textContent = d.dynamic
      ? FRSchema.describeDynamic({ offsetDays: d.offsetDays })
      : d.value;

    li.append(cb, label, val);
    list.appendChild(li);
  });
}

function renderResult(result) {
  const box = $('result');
  if (!result) { box.hidden = true; return; }

  box.hidden = false;
  box.className = `result ${result.ok ? 'ok' : 'bad'}`;
  box.innerHTML = '';

  const head = document.createElement('div');
  if (result.ok) {
    head.textContent = `Replayed ${result.completed}/${result.total} steps in ${(result.durationMs / 1000).toFixed(1)}s.`;
  } else if (result.aborted) {
    head.textContent = `Aborted after ${result.completed}/${result.total} steps.`;
  } else {
    head.textContent = `Failed at step ${(result.failedIndex ?? 0) + 1} of ${result.total}.`;
  }
  box.appendChild(head);

  if (result.error) {
    const code = document.createElement('code');
    code.textContent = result.error;
    box.appendChild(code);
  }

  // Which selector strategies actually carried the replay - the early warning
  // that a page has drifted since the recording was made.
  if (result.ok && Array.isArray(result.results)) {
    const tally = {};
    result.results.forEach((r) => { if (r.matchedBy) tally[r.matchedBy] = (tally[r.matchedBy] || 0) + 1; });
    const parts = Object.entries(tally).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ×${v}`);
    if (parts.length) {
      const code = document.createElement('code');
      code.textContent = `Matched by — ${parts.join(', ')}`;
      box.appendChild(code);
    }
  }
}

function render(payload) {
  view = payload;
  const { state, activeUrl } = payload;
  const rec = state.recording;
  const hasSteps = !!(rec && rec.steps.length);
  const hasData = !!(state.data && state.data.length);
  const busy = state.mode !== 'idle';

  const status = $('status');
  status.textContent =
    state.mode === 'recording' ? (state.appending ? 'APPENDING' : 'RECORDING') :
    state.mode === 'replaying' ? 'REPLAYING' : 'idle';
  status.className = `status ${state.mode}`;

  $('pageMeta').textContent = activeUrl || '';

  $('recName').textContent = rec ? rec.name : 'No recording';
  $('stepCount').textContent = rec ? `${rec.steps.length} step${rec.steps.length === 1 ? '' : 's'}` : '0 steps';

  $('btnRecord').disabled = busy;
  $('btnAppend').disabled = busy || !hasSteps;
  $('btnStop').disabled = state.mode !== 'recording';
  $('btnSave').disabled = !hasSteps;
  $('btnClear').disabled = !rec || busy;
  $('btnLoad').disabled = busy;
  $('btnSaveNamed').disabled = !hasSteps || busy;

  // Don't fight the user for the name field while they are typing in it.
  if (document.activeElement !== $('saveName')) {
    $('saveName').value = rec ? rec.name : '';
  }

  renderLibrary(state);
  renderDates(state);

  const modeLabel =
    state.lastReplayMode === 'batch' ? 'replay (batch, all rows)' :
    state.lastReplayMode === 'data' ? 'replay (with data)' : 'replay (verbatim)';
  $('hkReplayMode').textContent = modeLabel;

  $('dataCount').textContent = hasData ? `${state.data.length} row${state.data.length === 1 ? '' : 's'}` : 'none';
  $('btnClearData').disabled = !hasData;
  $('btnKeys').disabled = !hasSteps;

  $('btnReplay').disabled = !hasSteps || busy;
  $('btnReplayData').disabled = !hasSteps || !hasData || busy;
  $('btnBatch').disabled = !hasSteps || !hasData || state.data.length < 2 || busy;
  $('btnAbort').disabled = state.mode !== 'replaying';

  renderSteps(rec, state.progress, state.lastResult, state);
  $('optAppendAfter').checked = !!state.appendAfterReplay;

  const prog = $('progress');
  if (state.mode === 'replaying' && state.progress) {
    prog.hidden = false;
    const { index = 0, total = 1 } = state.progress;
    $('progressFill').style.width = `${Math.round(((index + 1) / total) * 100)}%`;
    const batch = state.batch && state.batch.total > 1 ? ` (row ${state.batch.index + 1}/${state.batch.total})` : '';
    $('progressText').textContent = `Step ${index + 1} of ${total}${batch}`;
  } else {
    prog.hidden = true;
  }

  renderResult(state.lastResult);
  applyStoredOptions(state.replayOptions);
}

async function refresh() {
  const payload = await send('get-state');
  if (payload && payload.ok) render(payload);
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

function downloadJson(filename, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function readJsonFile(input) {
  return new Promise((resolve, reject) => {
    const file = input.files && input.files[0];
    if (!file) { reject(new Error('No file chosen.')); return; }

    const reader = new FileReader();
    reader.onload = () => {
      try { resolve(JSON.parse(reader.result)); }
      catch (err) { reject(new Error(`${file.name} is not valid JSON: ${err.message}`)); }
    };
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.readAsText(file);
  });
}

function flashError(message) {
  const box = $('result');
  box.hidden = false;
  box.className = 'result bad';
  box.textContent = message;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function replayOptions() {
  const speedPct = Number($('optSpeed').value);
  return {
    highlight: $('optHighlight').checked,
    typeMode: $('optKeystrokes').checked ? 'keystrokes' : 'instant',
    dynamicDates: $('optDynamicDates').checked,
    speed: speedPct / 100
  };
}

/** Restore the options the worker remembers, so the popup agrees with the hotkey. */
function applyStoredOptions(opts) {
  if (!opts || document.body.dataset.optionsApplied) return;
  document.body.dataset.optionsApplied = '1';

  if (typeof opts.highlight === 'boolean') $('optHighlight').checked = opts.highlight;
  if (typeof opts.dynamicDates === 'boolean') $('optDynamicDates').checked = opts.dynamicDates;
  if (opts.typeMode) $('optKeystrokes').checked = opts.typeMode === 'keystrokes';
  if (typeof opts.speed === 'number') {
    $('optSpeed').value = String(Math.round(opts.speed * 100));
    $('optSpeed').dispatchEvent(new Event('input'));
  }
}

$('optSpeed').addEventListener('input', () => {
  const v = Number($('optSpeed').value);
  $('speedOut').textContent = v === 0 ? 'as fast as possible' : `${v}% of original human pacing`;
});

$('btnRecord').addEventListener('click', async () => {
  const res = await send('start-recording');
  if (!res.ok) flashError(res.error);
  refresh();
});

$('btnAppend').addEventListener('click', async () => {
  const res = await send('start-recording', { append: true });
  if (!res.ok) flashError(res.error);
  refresh();
});

$('optAppendAfter').addEventListener('change', async () => {
  await send('set-flags', { appendAfterReplay: $('optAppendAfter').checked });
});

$('btnStop').addEventListener('click', async () => {
  const res = await send('stop-recording');

  if (res && res.file) {
    $('saveMeta').textContent = res.file.ok
      ? `Appended steps saved → Downloads/${res.file.filename}`
      : `Appended steps saved, but the file write failed: ${res.file.error}`;
  }
  refresh();
});
$('btnClear').addEventListener('click', async () => { await send('clear-recording'); refresh(); });

$('btnSave').addEventListener('click', () => {
  const rec = view.state.recording;
  // Use whatever is in the name box, so exporting right after typing a new name
  // doesn't quietly write the old one.
  const name = $('saveName').value.trim() || rec.name;
  const safe = name.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
  downloadJson(`${safe || 'recording'}.json`, rec);
});

$('btnSaveNamed').addEventListener('click', async () => {
  const name = $('saveName').value.trim();
  if (!name) { $('saveMeta').textContent = 'Give the recording a name first.'; $('saveName').focus(); return; }

  const res = await send('save-recording', { name });
  $('saveMeta').textContent = res.ok ? savedMessage(res.saved) : res.error;
  refresh();
});

/** Say where it went — the whole point of naming it is being able to find it. */
function savedMessage(saved) {
  const what = saved.replaced ? `Replaced "${saved.name}"` : `Saved as "${saved.name}"`;
  if (saved.file && saved.file.ok) return `${what} → Downloads/${saved.file.filename}`;
  if (saved.file) return `${what} in the extension, but the file write failed: ${saved.file.error}`;
  return `${what}.`;
}

$('saveName').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('btnSaveNamed').click(); }
});

$('libPicker').addEventListener('change', async (e) => {
  const id = e.target.value;
  if (!id) return;

  const res = await send('select-recording', { id });
  if (!res.ok) flashError(res.error);
  $('saveMeta').textContent = 'Saving under an existing name replaces it.';
  refresh();
});

$('btnDelete').addEventListener('click', async () => {
  const entry = view.state.library.find((l) => l.id === view.state.activeRecordingId);
  if (!entry) return;
  if (!confirm(`Delete "${entry.name}"? This cannot be undone.`)) return;

  await send('delete-recording', { id: entry.id });
  $('saveMeta').textContent = `Deleted "${entry.name}".`;
  refresh();
});

$('lnkShortcuts').addEventListener('click', (e) => {
  e.preventDefault();
  // The shortcuts page cannot be opened with chrome.tabs.create from a popup
  // on all channels, but update() on the current tab works everywhere.
  chrome.tabs.update({ url: 'chrome://extensions/shortcuts' });
  window.close();
});

$('btnLoad').addEventListener('click', () => $('fileRecording').click());
$('fileRecording').addEventListener('change', async (e) => {
  try {
    const recording = await readJsonFile(e.target);
    const res = await send('load-recording', { recording });
    if (!res.ok) flashError(res.error);
  } catch (err) {
    flashError(err.message);
  }
  e.target.value = '';
  refresh();
});

$('btnLoadData').addEventListener('click', () => $('fileData').click());
$('fileData').addEventListener('change', async (e) => {
  try {
    const data = await readJsonFile(e.target);
    const res = await send('load-data', { data });
    if (!res.ok) { flashError(res.error); }
    else if (view && view.state.recording) {
      // Warn about keys that match no step - nearly always a typo.
      const rows = FRSchema.normalizeData(data);
      const unknown = new Set();
      rows.forEach((row) => FRSchema.unknownDataKeys(view.state.recording, row).forEach((k) => unknown.add(k)));
      $('dataMeta').textContent = unknown.size
        ? `Warning: ${unknown.size} key(s) match no step and will be ignored: ${[...unknown].join(', ')}`
        : `${rows.length} row(s) loaded. All keys match a recorded step.`;
    }
  } catch (err) {
    flashError(err.message);
  }
  e.target.value = '';
  refresh();
});

$('btnClearData').addEventListener('click', async () => {
  await send('clear-data');
  $('dataMeta').textContent = 'Replay uses the recorded values unless a data file overrides them by field key.';
  refresh();
});

$('btnKeys').addEventListener('click', () => {
  const box = $('keyList');
  if (!box.hidden) { box.hidden = true; return; }

  const keys = FRSchema.parameterKeys(view.state.recording);
  const template = {};
  keys.forEach((k) => { template[k.key] = k.example; });

  box.textContent =
    `${keys.length} overridable field(s). Template:\n\n` + JSON.stringify(template, null, 2);
  box.hidden = false;
});

$('btnReplay').addEventListener('click', async () => {
  const res = await send('replay', { mode: 'verbatim', options: replayOptions() });
  if (!res.ok) flashError(res.error);
  refresh();
});

$('btnReplayData').addEventListener('click', async () => {
  const res = await send('replay', { mode: 'data', options: replayOptions() });
  if (!res.ok) flashError(res.error);
  refresh();
});

$('btnBatch').addEventListener('click', async () => {
  const res = await send('replay', { mode: 'batch', options: replayOptions() });
  if (!res.ok) flashError(res.error);
  refresh();
});

$('btnAbort').addEventListener('click', async () => { await send('abort'); refresh(); });

$('btnPing').addEventListener('click', async () => {
  const res = await send('ping');
  $('pingOut').textContent = res.ok && res.page && res.page.ok
    ? `Connected — ${res.page.title || res.page.url}`
    : `Not connected: ${(res.page && res.page.error) || res.error || 'no content script'}`;
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.cmd === 'ui:refresh') refresh();
});

/** Show whatever the shortcuts are actually bound to, not what we suggested. */
function showRealShortcuts() {
  if (!chrome.commands || !chrome.commands.getAll) return;

  chrome.commands.getAll((commands) => {
    (commands || []).forEach((c) => {
      const el = c.name === 'replay-active' ? $('hkReplay')
        : c.name === 'toggle-recording' ? $('hkRecord')
          : null;
      if (el) el.textContent = c.shortcut || 'unassigned';
    });
  });
}

showRealShortcuts();
refresh();
setInterval(refresh, 1000);
