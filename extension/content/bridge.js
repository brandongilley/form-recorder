'use strict';

/**
 * Wires the recorder and player to extension messaging.
 *
 * Content scripts are re-injected on every page load, so this file is also
 * where a page reload mid-recording gets picked back up: it asks the worker
 * whether this tab is supposed to be recording, and re-arms itself if so.
 */
(function () {
  const send = (message) => {
    try {
      // The worker may be asleep or gone; nothing here is worth throwing over.
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch { /* extension context invalidated (reloaded during dev) */ }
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
          replaying: FRPlayer.isRunning()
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

      case 'page:info':
        sendResponse({
          ok: true,
          url: location.href,
          controls: document.querySelectorAll('input, select, textarea').length
        });
        return false;

      default:
        return false;
    }
  });

  // Re-arm after a reload if this tab was mid-recording.
  send({ cmd: 'content:ready', url: location.href });
})();
