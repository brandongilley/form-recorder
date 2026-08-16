'use strict';

/**
 * Owns all state.
 *
 * The popup cannot hold it: its JavaScript is destroyed the moment the popup
 * closes, which is the first thing that happens after you press Record. MV3
 * service workers get evicted too, so everything is mirrored to
 * chrome.storage.local and reloaded on demand.
 */

importScripts('/lib/schema.js');

const DEFAULT_STATE = {
  mode: 'idle',          // idle | recording | replaying
  tabId: null,           // tab being recorded or replayed
  recording: null,       // the current recording
  data: null,            // parsed data file (array of rows)
  progress: null,        // last player progress report
  lastResult: null,      // last replay result
  batch: null,           // { index, total } while replaying multiple rows

  // Saved recordings. The index lives here; each recording's steps live under
  // its own `rec:<id>` storage key so saving one does not rewrite them all.
  library: [],           // [{ id, name, savedAt, stepCount, startUrl }]
  activeRecordingId: null,

  // Remembered so the keyboard shortcut can replay without the popup open.
  replayOptions: { highlight: true, typeMode: 'instant', speed: 0, dynamicDates: true },
  lastReplayMode: 'verbatim',

  appending: false,          // this recording session is adding to an existing recording
  appendedFrom: 0,           // step count when the append started, for the popup's marker
  appendAfterReplay: false,  // drop straight into append mode when a replay finishes

  // Auto mode: read one field on the page, and run whichever recording carries
  // the matching category.
  categoryProbe: null,       // { target, label, matchMode, pickedAt }
  lastRouting: null          // { value, chosenName, chosenId, error } from the last auto run
};

let state = Object.assign({}, DEFAULT_STATE);
let loaded = false;

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

async function load() {
  if (loaded) return state;
  const stored = await chrome.storage.local.get('state');
  if (stored && stored.state) state = Object.assign({}, DEFAULT_STATE, stored.state);
  loaded = true;
  return state;
}

async function save() {
  await chrome.storage.local.set({ state });
  updateBadge();
}

/** A transient badge (✓/✗) outlives the popup, so hotkey runs still report back. */
let badgeFlashTimer = null;

function updateBadge() {
  if (badgeFlashTimer) return; // don't stomp on a result flash

  const text =
    state.mode === 'recording' ? String((state.recording && state.recording.steps.length) || 0) :
    state.mode === 'replaying' ? '▶' : '';
  const color = state.mode === 'recording' ? '#c0392b' : '#2f6fed';

  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
}

function flashBadge(text, color, title, ms = 5000) {
  clearTimeout(badgeFlashTimer);
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  if (title) chrome.action.setTitle({ title }).catch(() => {});

  badgeFlashTimer = setTimeout(() => {
    badgeFlashTimer = null;
    chrome.action.setTitle({ title: 'Form Recorder & Replayer' }).catch(() => {});
    updateBadge();
  }, ms);
}

// ---------------------------------------------------------------------------
// Recording library
// ---------------------------------------------------------------------------

const recKey = (id) => `rec:${id}`;
const newId = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Subfolder under the browser's download directory where named saves land. */
const EXPORT_DIR = 'form-recorder';

/** Names Windows refuses to give a file, with or without an extension. */
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Strip anything Windows or the downloads API will not accept in a filename. */
function safeFilename(name) {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*]/g, '-')                 // reserved on Windows
    .replace(/[\u0000-\u001F\u007F]/g, '')   // control characters
    .replace(/\s+/g, ' ')                    // runs of whitespace
    .replace(/^[.\s]+|[.\s]+$/g, '')           // leading/trailing dots and spaces
    .slice(0, 120)
    .trim();

  if (!cleaned) return 'recording';
  // "con.json" cannot be created on Windows, whatever the extension.
  return RESERVED_NAMES.test(cleaned) ? `${cleaned}-recording` : cleaned;
}

/**
 * Service workers have no URL.createObjectURL, so the file is handed to the
 * downloads API as a data: URL. TextEncoder first, because btoa alone mangles
 * any non-ASCII character that made it into a recorded value.
 */
function jsonDataUrl(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj, null, 2));
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return `data:application/json;base64,${btoa(binary)}`;
}

/**
 * Mirror a saved recording to a real file, so naming something actually
 * produces something you can find, keep, and re-import. Overwrites in place
 * rather than accumulating "name (1).json".
 */
async function writeRecordingFile(name, recording) {
  const filename = `${EXPORT_DIR}/${safeFilename(name)}.json`;
  try {
    await chrome.downloads.download({
      url: jsonDataUrl(recording),
      filename,
      conflictAction: 'overwrite',
      saveAs: false
    });
    return { ok: true, filename };
  } catch (err) {
    // A failed export must not lose the recording - storage already has it.
    return { ok: false, filename, error: String(err && err.message ? err.message : err) };
  }
}

async function readRecording(id) {
  if (!id) return null;
  const got = await chrome.storage.local.get(recKey(id));
  return got[recKey(id)] || null;
}

function indexEntry(id, name, recording) {
  return {
    id,
    name,
    category: recording.category || '',
    savedAt: new Date().toISOString(),
    stepCount: recording.steps.length,
    startUrl: recording.startUrl || ''
  };
}

/** Push the in-memory recording back into its library slot, if it has one. */
async function syncActiveRecording() {
  if (!state.activeRecordingId || !state.recording) return;
  await chrome.storage.local.set({ [recKey(state.activeRecordingId)]: state.recording });

  state.library = state.library.map((e) =>
    e.id === state.activeRecordingId
      ? Object.assign({}, e, { stepCount: state.recording.steps.length })
      : e);
}

/** Highest `sN` already used, so appended steps never collide with existing ids. */
function highestSeq(recording) {
  return (recording.steps || []).reduce((max, s) => {
    const m = /^s(\d+)$/.exec(s.id || '');
    return m ? Math.max(max, +m[1]) : max;
  }, 0);
}

const lastOffset = (recording) => {
  const steps = recording.steps || [];
  return steps.length ? (steps[steps.length - 1].tsOffsetMs || 0) : 0;
};

/** Saving under a name that already exists replaces that entry rather than duplicating it. */
async function saveToLibrary(name, recording, forceNew, category) {
  const clean = (name || '').trim() || `recording ${new Date().toLocaleString()}`;
  // `undefined` means "leave the category alone"; an empty string clears it.
  const cat = category === undefined ? (recording.category || '') : String(category).trim();
  const stored = Object.assign({}, recording, { name: clean, category: cat });

  const existing = forceNew ? null : state.library.find((e) => e.name === clean);
  const id = existing ? existing.id : newId();

  await chrome.storage.local.set({ [recKey(id)]: stored });

  const entry = indexEntry(id, clean, stored);
  state.library = existing
    ? state.library.map((e) => (e.id === id ? entry : e))
    : [entry, ...state.library];

  state.recording = stored;
  state.activeRecordingId = id;
  await save();

  const file = await writeRecordingFile(clean, stored);
  return { id, replaced: !!existing, name: clean, file };
}

// ---------------------------------------------------------------------------
// Talking to the page
// ---------------------------------------------------------------------------

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

/**
 * Send to a tab, injecting the content scripts first if they aren't there.
 * Needed because a tab loaded before the extension was installed (or reloaded)
 * has no listener yet.
 */
const CONTENT_FILES = [
  'lib/schema.js',
  'content/selector.js',
  'content/picker.js',
  'content/recorder.js',
  'content/player.js',
  'content/sweeper.js',
  'content/bridge.js'
];

async function injectContentScripts(tabId) {
  // Each file no-ops if its half is already there, so this is safe to repeat.
  await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
}

async function sendToTab(tabId, message) {
  let first;
  try {
    first = await chrome.tabs.sendMessage(tabId, message);
    // A listener that answers nothing is a page still running content scripts
    // from before this command existed - the usual state during development,
    // and indistinguishable from success unless it is caught here.
    if (first !== undefined) return first;
  } catch { /* no listener at all: fall through and inject */ }

  try {
    await injectContentScripts(tabId);
    const res = await chrome.tabs.sendMessage(tabId, message);
    if (res === undefined) {
      return {
        ok: false,
        stale: true,
        error: `This page did not answer "${message.cmd}". Refresh the page and try again.`
      };
    }
    return res;
  } catch (err) {
    const detail = String(err && err.message ? err.message : err);
    // chrome:// pages, the Web Store, and PDF viewers cannot be scripted at all.
    return {
      ok: false,
      error: /cannot be scripted|Cannot access|Extension manifest/i.test(detail)
        ? `The extension is not allowed to run on this page (${detail}).`
        : detail
    };
  }
}

// ---------------------------------------------------------------------------
// Category routing
// ---------------------------------------------------------------------------

/**
 * Read the nominated field on the active tab and work out which saved recording
 * its value routes to. Returns a result object rather than throwing, because
 * every failure here is one the user needs spelled out: no probe configured,
 * field missing, field empty, no category matches, or two categories tie.
 */
async function resolveByCategory() {
  const probe = state.categoryProbe;
  if (!probe) {
    return { ok: false, error: 'No category field chosen yet — use "Pick field" first.' };
  }

  const tab = await activeTab();
  if (!tab) return { ok: false, error: 'No active tab.' };

  const read = await sendToTab(tab.id, { cmd: 'probe:read', target: probe.target });
  if (!read || !read.ok) {
    return { ok: false, error: (read && read.error) || 'Could not read the category field.' };
  }

  const value = (read.value || '').trim();
  if (!value) {
    return { ok: false, value: '', error: `The category field ("${probe.label}") is empty.` };
  }

  const withCategories = state.library.filter((e) => e.category);
  if (!withCategories.length) {
    return { ok: false, value, error: 'No saved recording has a category yet.' };
  }

  const routed = FRSchema.routeToRecording(value, withCategories, probe.matchMode || 'exact');
  if (!routed.ok) {
    const known = FRSchema.knownCategories(withCategories);
    return {
      ok: false,
      value,
      error: `Nothing matches "${value}". Known categories: ${known.join(', ')}.`
    };
  }

  if (routed.ambiguous) {
    const names = routed.tied.map((e) => e.name).join(', ');
    return {
      ok: false,
      value,
      error: `"${value}" matches more than one recording with the same category: ${names}.`
    };
  }

  return {
    ok: true,
    value,
    matchedBy: read.matchedBy,
    chosenId: routed.entry.id,
    chosenName: routed.entry.name,
    chosenCategory: routed.entry.category
  };
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

/**
 * Shared by the popup and the keyboard shortcut. The shortcut passes no
 * options, so the last ones chosen in the popup are reused - which is why they
 * are persisted rather than read out of the DOM.
 */
async function startReplay(mode, options) {
  const tab = await activeTab();
  if (!tab) return { ok: false, error: 'No active tab.' };
  if (state.mode !== 'idle') {
    return { ok: false, error: `Busy: already ${state.mode}.` };
  }

  const wanted = mode || state.lastReplayMode || 'verbatim';

  // Auto mode picks the recording from the page before anything else happens.
  if (wanted === 'auto') {
    const routed = await resolveByCategory();
    state.lastRouting = routed;

    if (!routed.ok) {
      await save();
      return { ok: false, error: routed.error, routed };
    }

    const chosen = await readRecording(routed.chosenId);
    if (!chosen) {
      await save();
      return { ok: false, error: `"${routed.chosenName}" is no longer stored.` };
    }

    state.recording = chosen;
    state.activeRecordingId = routed.chosenId;
  }

  if (!state.recording || !state.recording.steps.length) {
    return { ok: false, error: 'No recording selected.' };
  }
  const hasData = !!(state.data && state.data.length);

  const rows =
    wanted === 'data' && hasData ? [state.data[0]] :
    wanted === 'batch' && hasData ? state.data :
    [null];

  if ((wanted === 'data' || wanted === 'batch') && !hasData) {
    return { ok: false, error: 'That replay mode needs a data file loaded.' };
  }

  if (options) state.replayOptions = options;
  state.lastReplayMode = wanted;
  state.mode = 'replaying';
  state.tabId = tab.id;
  state.progress = null;
  state.lastResult = null;
  state.batch = { index: 0, total: rows.length, results: [] };
  state.pendingRows = rows;
  await save();

  const res = await sendToTab(tab.id, {
    cmd: 'player:run',
    recording: state.recording,
    options: Object.assign({}, state.replayOptions, { row: rows[0] })
  });

  if (!res || !res.ok) {
    state.mode = 'idle';
    await save();
    return { ok: false, error: (res && res.error) || 'Could not start replay on this page.' };
  }
  return { ok: true, state };
}

// ---------------------------------------------------------------------------
// Commands from the popup
// ---------------------------------------------------------------------------

const COMMANDS = {
  async 'get-state'() {
    const tab = await activeTab();
    return {
      ok: true,
      state,
      activeTabId: tab ? tab.id : null,
      activeUrl: tab ? tab.url : null
    };
  },

  /**
   * `append: true` keeps the loaded recording and adds to the end of it. The
   * point is to record a flow without its irreversible last step, satisfy
   * yourself that replay works, and only then add the submit click - without
   * re-recording everything in front of it.
   */
  async 'start-recording'(msg) {
    const append = !!(msg && msg.append);
    const tab = await activeTab();
    if (!tab) return { ok: false, error: 'No active tab.' };

    if (append && (!state.recording || !state.recording.steps.length)) {
      return { ok: false, error: 'Nothing to append to — select a recording first.' };
    }

    const options = append
      ? { seq: highestSeq(state.recording), tsBase: lastOffset(state.recording) }
      : {};

    if (!append) {
      // A fresh recording must let go of the library slot, or stopping it would
      // overwrite the saved recording that happened to be selected.
      state.recording = FRSchema.emptyRecording(tab.url);
      state.activeRecordingId = null;
    }

    state.mode = 'recording';
    state.appending = append;
    state.appendedFrom = append ? state.recording.steps.length : 0;
    state.tabId = tab.id;
    state.progress = null;
    state.lastResult = null;
    await save();

    const res = await sendToTab(tab.id, { cmd: 'recorder:start', options });
    if (!res || !res.ok) {
      state.mode = 'idle';
      state.appending = false;
      await save();
      return { ok: false, error: (res && res.error) || 'Could not start the recorder on this page.' };
    }
    return { ok: true, state };
  },

  async 'stop-recording'() {
    const wasAppending = state.appending && !!state.activeRecordingId;

    if (state.tabId != null) await sendToTab(state.tabId, { cmd: 'recorder:stop' });
    state.mode = 'idle';
    state.appending = false;

    // Appended steps only reach the library copy here, not on every keystroke.
    await syncActiveRecording();
    await save();

    // An append mutates an already-saved recording, so refresh its file too.
    let file = null;
    if (wasAppending) file = await writeRecordingFile(state.recording.name, state.recording);

    return { ok: true, state, file };
  },

  async 'delete-step'(msg) {
    if (!state.recording) return { ok: false, error: 'No recording loaded.' };

    const before = state.recording.steps.length;
    state.recording.steps = state.recording.steps.filter((s) => s.id !== msg.stepId);
    if (state.recording.steps.length === before) return { ok: false, error: 'No such step.' };

    await syncActiveRecording();
    await save();
    return { ok: true, state };
  },

  async 'clear-recording'() {
    state.recording = null;
    state.progress = null;
    state.lastResult = null;
    state.batch = null;
    await save();
    return { ok: true, state };
  },

  async 'load-recording'(msg) {
    const check = FRSchema.validateRecording(msg.recording);
    if (!check.ok) return { ok: false, error: check.errors.join(' ') };

    state.recording = msg.recording;
    state.progress = null;
    state.lastResult = null;

    // A recording loaded from a file joins the library, so it shows up in the
    // picker instead of vanishing when the next one is loaded.
    const saved = await saveToLibrary(msg.name || msg.recording.name, msg.recording, false);
    return { ok: true, state, saved };
  },

  // --- library ---------------------------------------------------------------

  async 'save-recording'(msg) {
    if (!state.recording || !state.recording.steps.length) {
      return { ok: false, error: 'Nothing to save.' };
    }
    const saved = await saveToLibrary(msg.name, state.recording, !!msg.forceNew, msg.category);
    return { ok: true, state, saved };
  },

  // --- category routing ------------------------------------------------------

  /** Put the page into pick-an-element mode; the result arrives as picker:picked. */
  async 'pick-category-field'() {
    const tab = await activeTab();
    if (!tab) return { ok: false, error: 'No active tab.' };

    const res = await sendToTab(tab.id, { cmd: 'picker:start' });
    if (!res || !res.ok) {
      return { ok: false, error: (res && res.error) || 'Could not start the picker on this page.' };
    }
    return { ok: true };
  },

  /**
   * Answer every "No" radio on the page in one go. Deliberately not a recorded
   * step: it is a shortcut for setting a form up, not part of the flow being
   * captured, and it stays out of the recording even when one is running.
   */
  async 'mark-no'(msg) {
    const tab = await activeTab();
    if (!tab) return { ok: false, error: 'No active tab.' };

    const res = await sendToTab(tab.id, { cmd: 'sweep:no', options: (msg && msg.options) || {} });
    if (!res || !res.ok) {
      return { ok: false, error: (res && res.error) || 'Could not sweep this page.' };
    }
    return { ok: true, report: res };
  },

  async 'clear-category-probe'() {
    state.categoryProbe = null;
    state.lastRouting = null;
    await save();
    return { ok: true, state };
  },

  async 'set-match-mode'(msg) {
    if (state.categoryProbe) state.categoryProbe.matchMode = msg.matchMode || 'exact';
    await save();
    return { ok: true, state };
  },

  /** Read the probe field and report which recording it would choose, without running it. */
  async 'test-routing'() {
    const routed = await resolveByCategory();
    state.lastRouting = routed;
    await save();
    return { ok: true, state, routed };
  },

  async 'select-recording'(msg) {
    const recording = await readRecording(msg.id);
    if (!recording) return { ok: false, error: 'That recording is no longer stored.' };

    state.recording = recording;
    state.activeRecordingId = msg.id;
    state.progress = null;
    state.lastResult = null;
    await save();
    return { ok: true, state };
  },

  async 'delete-recording'(msg) {
    await chrome.storage.local.remove(recKey(msg.id));
    state.library = state.library.filter((e) => e.id !== msg.id);

    if (state.activeRecordingId === msg.id) {
      state.activeRecordingId = null;
      state.recording = null;
    }
    await save();
    return { ok: true, state };
  },

  /** Toggle whether a date step recomputes at replay time. */
  async 'set-step-dynamic'(msg) {
    if (!state.recording) return { ok: false, error: 'No recording loaded.' };

    const step = state.recording.steps.find((s) => s.id === msg.stepId);
    if (!step || !step.dateInfo) return { ok: false, error: 'That step has no recognised date.' };

    if (msg.on) {
      step.dynamic = {
        base: 'today',
        offsetDays: step.dateInfo.offsetDays,
        format: step.dateInfo.format
      };
    } else {
      delete step.dynamic;
    }

    // Keep the stored copy in step with what the popup is showing.
    if (state.activeRecordingId) {
      await chrome.storage.local.set({ [recKey(state.activeRecordingId)]: state.recording });
    }
    await save();
    return { ok: true, state };
  },

  async 'load-data'(msg) {
    state.data = FRSchema.normalizeData(msg.data);
    await save();
    return { ok: true, state, rows: state.data.length };
  },

  async 'clear-data'() {
    state.data = null;
    await save();
    return { ok: true, state };
  },

  /** Sticky toggles that must also apply to a keyboard-shortcut replay. */
  async 'set-flags'(msg) {
    if (typeof msg.appendAfterReplay === 'boolean') state.appendAfterReplay = msg.appendAfterReplay;
    await save();
    return { ok: true, state };
  },

  async replay(msg) {
    return startReplay(msg.mode, msg.options);
  },

  async abort() {
    if (state.tabId != null) await sendToTab(state.tabId, { cmd: 'player:abort' });
    state.mode = 'idle';
    state.batch = null;
    state.pendingRows = null;
    await save();
    return { ok: true, state };
  },

  async ping() {
    const tab = await activeTab();
    if (!tab) return { ok: false, error: 'No active tab.' };
    const res = await sendToTab(tab.id, { cmd: 'ping' });
    return { ok: true, tab: { id: tab.id, url: tab.url }, page: res };
  }
};

// ---------------------------------------------------------------------------
// Events from content scripts
// ---------------------------------------------------------------------------

async function onRecorderStep(step, sender) {
  if (state.mode !== 'recording') return;
  if (sender.tab && state.tabId !== sender.tab.id) return;

  state.recording.steps.push(step);
  await save();
  chrome.runtime.sendMessage({ cmd: 'ui:refresh' }).catch(() => {});
}

async function onPlayerFinished(result) {
  const rows = state.pendingRows || [];
  const batch = state.batch;

  if (batch) {
    batch.results.push({
      row: batch.index,
      ok: !!result.ok,
      error: result.error || null,
      completed: result.completed,
      total: result.total
    });
  }

  const moreRows = batch && result.ok && batch.index + 1 < rows.length;

  if (moreRows) {
    batch.index += 1;
    await save();
    chrome.runtime.sendMessage({ cmd: 'ui:refresh' }).catch(() => {});

    // Reload the page between rows so each submission starts from a clean form.
    if (state.tabId != null) {
      await chrome.tabs.reload(state.tabId);
      await waitForTabComplete(state.tabId);
      await sendToTab(state.tabId, {
        cmd: 'player:run',
        recording: state.recording,
        options: Object.assign({}, state.replayOptions, { row: rows[batch.index] })
      });
    }
    return;
  }

  state.mode = 'idle';
  state.lastResult = result;
  state.pendingRows = null;
  await save();

  // The popup is usually shut by now (always, for a hotkey run), so the badge
  // is the only place the outcome can land.
  if (result.ok) {
    flashBadge('✓', '#1f8a4c', `Replayed ${result.completed} steps successfully`);
  } else if (result.aborted) {
    flashBadge('■', '#6a7484', 'Replay aborted');
  } else {
    flashBadge('✗', '#c0392b', `Replay failed at step ${(result.failedIndex ?? 0) + 1}: ${result.error || ''}`);
  }

  // The page is now sitting in exactly the state the recording leaves it in,
  // which is the only moment when appending the next step makes sense.
  if (result.ok && state.appendAfterReplay && (!batch || batch.total === 1)) {
    const started = await COMMANDS['start-recording']({ append: true });
    if (started.ok) {
      flashBadge('●', '#c0392b', 'Replay finished — now recording, continue where it left off');
    }
  }

  chrome.runtime.sendMessage({ cmd: 'ui:refresh' }).catch(() => {});
}

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;

    const check = () => {
      chrome.tabs.get(tabId).then((tab) => {
        if (tab.status === 'complete') {
          // Give the freshly injected content scripts a moment to register.
          setTimeout(resolve, 300);
        } else if (Date.now() < deadline) {
          setTimeout(check, 150);
        } else {
          resolve();
        }
      }).catch(resolve);
    };
    check();
  });
}

// ---------------------------------------------------------------------------
// Message router
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.cmd) return false;

  (async () => {
    await load();

    if (msg.cmd === 'recorder:step') { await onRecorderStep(msg.step, sender); return; }

    if (msg.cmd === 'player:progress') {
      state.progress = msg.info;
      chrome.runtime.sendMessage({ cmd: 'ui:refresh' }).catch(() => {});
      return;
    }

    if (msg.cmd === 'player:finished') { await onPlayerFinished(msg.result); return; }

    if (msg.cmd === 'picker:picked') {
      if (msg.result) {
        state.categoryProbe = {
          target: msg.result.target,
          label: msg.result.label,
          matchMode: (state.categoryProbe && state.categoryProbe.matchMode) || 'exact',
          pickedAt: new Date().toISOString(),
          sampleValue: msg.result.read ? (msg.result.read.text || msg.result.read.value) : ''
        };
        state.lastRouting = null;
        await save();
      }
      chrome.runtime.sendMessage({ cmd: 'ui:refresh' }).catch(() => {});
      return;
    }

    if (msg.cmd === 'content:ready') {
      // A page load during recording: re-arm and note the navigation.
      if (state.mode === 'recording' && sender.tab && sender.tab.id === state.tabId) {
        await sendToTab(state.tabId, {
          cmd: 'recorder:start',
          options: {
            seq: highestSeq(state.recording),
            tsBase: lastOffset(state.recording),
            emitNavigate: true
          }
        });
      }
      return;
    }

    const handler = COMMANDS[msg.cmd];
    if (!handler) { sendResponse({ ok: false, error: `Unknown command "${msg.cmd}"` }); return; }

    try {
      sendResponse(await handler(msg));
    } catch (err) {
      sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
    }
  })();

  return true; // response is asynchronous
});

// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------

chrome.commands.onCommand.addListener((command) => {
  (async () => {
    await load();

    if (command === 'replay-active') {
      if (state.mode === 'replaying') {
        // Second press while running means "stop".
        await COMMANDS.abort();
        flashBadge('■', '#6a7484', 'Replay aborted');
        return;
      }

      const res = await startReplay(null, null);
      if (!res.ok) {
        flashBadge('!', '#c0392b', `Cannot replay: ${res.error}`);
      } else if (state.lastReplayMode === 'auto' && state.lastRouting && state.lastRouting.ok) {
        // Auto mode chose for you, so say what it chose before it starts.
        chrome.action.setTitle({
          title: `Auto: "${state.lastRouting.value}" → ${state.lastRouting.chosenName}`
        }).catch(() => {});
      }
      return;
    }

    if (command === 'toggle-recording') {
      if (state.mode === 'recording') {
        await COMMANDS['stop-recording']();
        flashBadge(String(state.recording ? state.recording.steps.length : 0), '#1f8a4c',
          'Recording stopped — open the popup to save it');
      } else if (state.mode === 'idle') {
        const res = await COMMANDS['start-recording']();
        if (!res.ok) flashBadge('!', '#c0392b', `Cannot record: ${res.error}`);
      }
    }
  })();
});

chrome.runtime.onInstalled.addListener(() => { load().then(updateBadge); });
chrome.runtime.onStartup.addListener(() => { load().then(updateBadge); });
