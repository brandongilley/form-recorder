'use strict';

/**
 * Wires the recorder and player to extension messaging.
 *
 * Content scripts are re-injected on every page load, so this file is also
 * where a page reload mid-recording gets picked back up: it asks the worker
 * whether this tab is supposed to be recording, and re-arms itself if so.
 */
(function (global) {
  // Re-injection is how a stale tab gets caught up, so this file must be safe
  // to run twice: a second listener would answer every message twice and record
  // every step twice.
  if (global.__FR_BRIDGE__) return;
  global.__FR_BRIDGE__ = true;

  const send = (message) => {
    try {
      // The worker may be asleep or gone; nothing here is worth throwing over.
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch { /* extension context invalidated (reloaded during dev) */ }
  };

  /** This page is running a copy of the content scripts older than the command. */
  const STALE = {
    ok: false,
    stale: true,
    error: 'This page is running an older copy of the extension. Reload the extension at ' +
           'chrome://extensions, then refresh this page.'
  };

  function startRecording(options) {
    return FRRecorder.start((step) => send({ cmd: 'recorder:step', step }), options);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg && msg.cmd) {
      case 'ping':
        sendResponse({
          ok: true,
          url: location.href,
          title: document.title,
          recording: FRRecorder.isActive(),
          replaying: FRPlayer.isRunning(),
          // Which content scripts this page actually has. A page still running a
          // copy from before picker.js existed is the usual reason a command
          // "does nothing", so say so instead of failing silently.
          has: {
            picker: typeof FRPicker !== 'undefined',
            recorder: typeof FRRecorder !== 'undefined',
            player: typeof FRPlayer !== 'undefined'
          }
        });
        return false;

      case 'recorder:start':
        sendResponse({ ok: startRecording(msg.options || {}) });
        return false;

      case 'recorder:stop':
        sendResponse({ ok: FRRecorder.stop() });
        return false;

      case 'player:run':
        FRPlayer.run(msg.recording, Object.assign({}, msg.options, {
          onProgress: (info) => send({
            cmd: 'player:progress',
            // The step object is echoed back for the popup's log; keep it small.
            info: {
              phase: info.phase,
              index: info.index,
              total: info.total,
              error: info.error,
              step: info.step ? { id: info.step.id, type: info.step.type, fieldKey: info.step.fieldKey } : null,
              outcome: info.outcome || null
            }
          })
        })).then((result) => send({ cmd: 'player:finished', result }));

        sendResponse({ ok: true, started: true });
        return false;

      case 'player:abort':
        FRPlayer.abort();
        sendResponse({ ok: true });
        return false;

      case 'picker:start':
        if (typeof FRPicker === 'undefined') { sendResponse(STALE); return false; }
        FRPicker.start((result) => send({ cmd: 'picker:picked', result }));
        sendResponse({ ok: true });
        return false;

      case 'picker:stop':
        if (typeof FRPicker === 'undefined') { sendResponse(STALE); return false; }
        sendResponse({ ok: FRPicker.stop() });
        return false;

      case 'sweep:no':
        if (typeof FRSweeper === 'undefined') { sendResponse(STALE); return false; }
        FRSweeper.markNo(msg.options || {}).then(sendResponse, (err) =>
          sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
        return true; // async

      case 'probe:read':
        if (typeof FRPicker === 'undefined') { sendResponse(STALE); return false; }
        FRPicker.readProbe(msg.target, msg.timeoutMs).then(sendResponse);
        return true; // async

      case 'page:info':
        sendResponse({
          ok: true,
          url: location.href,
          controls: document.querySelectorAll('input, select, textarea').length
        });
        return false;

      default:
        // Answering is what makes a stale page distinguishable from a missing
        // one: staying quiet just resolves the sender's promise with undefined.
        sendResponse({ ok: false, error: `This page does not understand "${msg && msg.cmd}".` });
        return false;
    }
  });

  // Re-arm after a reload if this tab was mid-recording.
  send({ cmd: 'content:ready', url: location.href });
})(typeof self !== 'undefined' ? self : this);
