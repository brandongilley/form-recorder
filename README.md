# Form Recorder & Replayer

A Chrome/Edge MV3 extension that records what you do to a web form, saves it as JSON, and replays it —
either verbatim, or with different values supplied by a data file.

Ships with a deliberately awkward 10-tab test form to develop and regression-test against.

```
webapp/       test form + zero-dependency Node server
extension/    the MV3 extension (no build step, no dependencies)
recordings/   saved recordings and example data files
tools/        diff-submissions.js, for asserting what a replay actually submitted
```

---

## Quick start

**1. Run the test form**

```bash
node webapp/server.js
```

Open <http://localhost:5173>.

**2. Load the extension**

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked**
4. Select the `extension` folder
5. Pin "Form Recorder & Replayer" to the toolbar

**3. Record, then replay**

1. Open the form, click the extension icon, press **● Record**. The badge counts steps as you go.
2. Fill the form out and submit it.
3. Press **■ Stop**, type a name, press **Save**.
4. Reload the form and press **Replay**. It should reproduce your run.

---

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+Shift+Y` | Replay on the current tab. Press again while it runs to abort. |
| `Ctrl+Shift+U` | Start / stop recording on the current tab. |

No popup needed. The shortcut uses the replay mode and options you last chose in the popup — so if you
last ran "With data", the shortcut does too, and if you last ran **Auto**, the shortcut reads the
category field and picks the recording for you.
The popup's Shortcuts panel always shows the current mode, and reads back the *actual* key bindings
rather than the suggested ones.

Since the popup is closed during a shortcut run, the **toolbar badge is the feedback**: `▶` while
running, then `✓` green or `✗` red for five seconds. Hover the icon for the failure message.

Rebind them at `chrome://extensions/shortcuts` (there's a link in the popup). Chrome silently drops a
suggested shortcut that another extension already claimed, so if nothing happens, check there first.

---

## Saved recordings — and where they actually live

**Save** writes to two places at once:

| | Location | Notes |
|---|---|---|
| Browser storage | `chrome.storage.local`, key `rec:<id>` | What the popup's dropdown reads. **Deleted if you remove the extension.** Tied to one Chrome profile; does not sync. |
| A real file | `Downloads/form-recorder/<name>.json` | Yours to keep, move into version control, or re-import. Overwritten in place on re-save — no `name (1).json` pile-up. |

So naming a recording gives you a findable file, not just a browser-side entry. The popup tells you the
exact path after each save. Appending to a recording refreshes its file too, when you press Stop.

Pick a recording from the dropdown to make it active; everything else in the popup — replay, data
overrides, the keyboard shortcut — acts on the active one.

- **Save** stores under the name in the text box. An existing name **replaces** that entry rather than
  duplicating it; the popup says which it did.
- **Delete** removes the selected recording from storage, after a confirm. It does **not** delete the
  exported file — that stays in Downloads.
- **Export JSON** writes a one-off copy to the top of your Downloads folder, using whatever is currently
  in the name box. **Import JSON** reads one back in, and the imported recording joins the library.

The library index is kept in `state`, but each recording's steps live under their own `rec:<id>` storage
key — saving one recording doesn't rewrite all the others.

The file write needs the `downloads` permission, and goes out as a `data:` URL because service workers
have no `URL.createObjectURL`. Filenames are sanitised for Windows: reserved characters become `-`,
control characters are dropped, device names like `con` get a suffix (`con.json` cannot exist on
Windows), and the name is capped at 120 characters. Non-ASCII names survive intact.

---

## Auto mode — let the page choose the recording

Instead of picking a recording yourself, you can have the extension read one field on the page and run
whichever recording carries the matching **category**.

**Setting it up**

1. Give each recording a category: select it, type into the **Category** box, press **Save**. That works
   on recordings you already have — no re-recording. The box autocompletes from categories already in use.
2. In the **Auto mode** panel, press **Pick field**. The popup closes and the page enters a picker: hover
   to highlight, and the banner shows what each element currently reads. Click the field that decides the
   category. `Esc` cancels.
3. Choose how to match — the field value **equals** / **contains** / **starts with** the category.
4. Press **Test**. It reads the field and tells you which recording it *would* run, without running it.

**Using it:** press **Auto** in the popup, or set auto as the last-used mode and just hit `Ctrl+Shift+Y`.
It reads the field, selects the recording, and replays it. You can still pick a recording from the
dropdown and replay it directly whenever you want — auto is an extra button, not a mode switch.

Details worth knowing:

- **Selects report their visible text, not their value.** A `<select>` showing "Canada" with
  `value="CA"` routes on `Canada`, because that's what you'd naturally type as a category. Text inputs
  report their value; non-form elements report their text content; a checked radio reports its label.
- **Matching ignores case and extra whitespace.** `  AUTO   RENEWAL  ` matches `auto renewal`.
- **Under `contains`, the most specific category wins.** With categories `auto` and `auto renewal`, a
  field reading "Auto Renewal Notice" runs the `auto renewal` recording — not whichever happened to be
  saved first.
- **Failures are explicit, never silent.** No field chosen, field missing from the page, field empty,
  no category matches (it lists the ones it knows), or two recordings sharing a category — each stops
  the replay with a message rather than guessing. Nothing runs unless the routing is unambiguous.
- The picker **swallows the whole mouse sequence**, so nominating a tab, a checkbox, or the submit
  button doesn't also press it.
- The category is stored on the recording itself, so it travels with the exported JSON.

---

## Adding to a recording you already have

Recording a form that ends in a **Submit** is awkward: you can't rehearse it without actually
submitting. So don't record the submit at first.

1. Record everything **up to but not including** the irreversible step. Save it.
2. Reload and **Replay** as often as you like. It fills the form and stops. Nothing is submitted, so
   you can confirm every field lands correctly.
3. Once you trust it, press **＋ Append**, click Submit, press **■ Stop**.

The submit click is added to the end of the existing recording. Nothing in front of it is re-recorded.

The **Start appending when replay finishes** checkbox automates the handoff: replay runs, and the
moment it finishes the recorder starts in append mode, with the page sitting in exactly the state the
recording leaves it in — which is the only moment when appending the next step makes sense. The badge
turns red to tell you it is now recording.

While appending, the step list shows an **appended below** divider so it's obvious what's new, and the
status reads `APPENDING` rather than `RECORDING`. Every step row has an **✕** to delete it, so a
misclick during an append doesn't mean starting over.

Details that matter:
- Appended steps continue the id sequence (`s16` → `s17`), so ids stay unique even after deletions.
- They also continue the **timeline**, so "replay at original pacing" doesn't see a jump back to zero.
- Appending writes through to the saved recording when you press Stop — no separate save needed.
- Pressing **● Record** (not Append) starts a genuinely new recording and *releases* the selected
  library slot, so it can't overwrite the saved recording that happened to be selected.

---

## Dates that move with the calendar

A date you type is usually one of two things: something fixed, like a date of birth, or "today". The
recorder can tell them apart, so it does.

**A date value equal to today is automatically marked dynamic** and recomputed on every replay. Every
other date stays exactly as recorded. A recording made today and replayed next month puts next month's
date in the "today" field, and still puts `1988-04-12` in the birthday field.

The popup's **Dates** panel lists every date step it recognised, with a tick box each:

```
☑  Available from        today
☐  Date of birth         1988-04-12
☐  Available until       2026-09-29
```

Ticking a non-today date makes it dynamic too, keeping its **offset**: a date recorded 45 days out
replays as "45 days from today". The offset is measured at record time, so you don't need to re-record
to change your mind.

- Recognised formats: `yyyy-mm-dd` (`<input type=date>`), `yyyy-mm-ddThh:mm` (`datetime-local`, keeping
  the time of day), and `m/d/yyyy` / `mm/dd/yyyy` in text inputs. Padding round-trips exactly.
- Anything ambiguous or unparseable stays a literal string. `dd/mm/yyyy` is deliberately *not* guessed
  at, and values like `98101` or `185000` are correctly left alone.
- Impossible dates (`02/31/2026`) are rejected rather than normalised into the wrong day.
- Date maths is done in local time — a UTC day boundary is off by one for most of the world.
- **Precedence:** a data-file override beats a dynamic date, which beats the recorded literal.
- Untick **Recompute dynamic dates** in the Replay panel to force literal values for one run.

---

## How replay decides what to click

Recording one selector per element is what makes these tools brittle. Every step here stores a **ranked
list of candidates**, and replay uses the first that identifies exactly one element:

| Rank | Strategy | Example |
|------|----------|---------|
| 1 | test attribute | `[data-testid="first-name"]` |
| 2 | human-authored `id` | `#firstName` — skipped when the id looks generated (`ctl-8471`, `mui-2213`, `:r7`) |
| 3 | `name`, or `name`+`value` for radios | `[name="title"][value="dr"]` |
| 4 | label text | "Mobile phone" → its control, via `for=`, wrapping, or nearest control in the label's container |
| 5 | `aria-label` | `input[aria-label="Asset 1 value"]` |
| 6 | role + accessible name | the button named "Add asset" |
| 7 | position in list | the 2nd `[role=option]` — the right answer for an autocomplete suggestion whose text depends on the query |
| 8 | placeholder | |
| 9 | structural CSS path | last resort |

The popup reports which strategy carried each replay ("Matched by — id ×46, name ×6, label text ×3").
When that mix starts drifting toward the bottom of the table, the page has changed under your recording.

**Timing.** Two mechanisms, no `sleep()` calls:
- `resolve()` waits for an element to appear, waking on DOM mutations, up to 10s (20s for steps the
  recorder marked as dynamically-appearing).
- `settle()` runs after each step and waits for `[aria-busy]` to clear *and* the DOM to stop changing
  for 250ms. The quiet window is deliberately longer than a typical input debounce, so a search kicked
  off by a fill is caught here rather than raced by the next step.

---

## Data-driven replay

Every value step carries a **`fieldKey`** — `panel.name`, or `panel.labelSlug` when the control has no
usable name. A data file overrides values by that key; anything absent keeps its recorded value.

Press **Show keys** in the popup to dump a template of every overridable key in the loaded recording.

```json
{
  "personal.firstName": "Bob",
  "personal.title": "mr",
  "contact.contactPref.sms": false,
  "employer.employerSearch": "contoso",
  "insurance.riders": ["disability"],
  "address.country": "CA",
  "address.state": "ON"
}
```

- Booleans (or `"yes"`/`"no"`/`1`/`0`) drive checkboxes; the player only clicks when the state actually
  differs, so re-running is idempotent.
- Arrays drive multi-selects.
- Selects match on `value` first, then on visible option text — data files get written by humans, who
  reach for the label.
- Overriding a **radio** re-targets the step: the recording points at the specific option that was
  clicked, so the player rebuilds the selector as `[name=…][value=<new>]`.
- Keys matching no step are reported in the popup rather than silently ignored.

Wrap the object in an array for **batch** replay. The worker reloads the page between rows so each run
starts from a clean form.

```bash
# example files
recordings/example-data-single.json
recordings/example-data-batch.json
```

---

## The test form

Ten tabs at <http://localhost:5173>, built to be annoying in the ways real forms are:

| Tab | What it exercises |
|-----|-------------------|
| 1 Personal | text, date, radio group, select, number |
| 2 Contact | email, checkbox group, textarea, **a tel input with no `name`, a generated id, and the real `<input>` three wrappers deep** |
| 3 Employer | **async autocomplete** — `/api/lookup` sleeps 700–1000ms on purpose, then a suggestion click auto-fills three read-only fields |
| 4 Employment | radio → **conditional fieldset** appears for "Self-employed" |
| 5 Income | number, range slider, select, **another no-name/generated-id input**, checkbox → conditional |
| 6 Address | country select **repopulates** the state select |
| 7 Assets | **dynamic repeater** — rows added and removed at runtime |
| 8 Insurance | two checkbox → conditional panels, `<select multiple>` |
| 9 Preferences | radios, toggles, date range with cross-field validation, **a no-name textarea** |
| 10 Review | live summary, **validation gate**, consent checkbox, submit |

Four controls deliberately have no `name` and a generated-looking id. If every control were clean, the
selector fallbacks would never be tested here — they'd fail for the first time on your real target.

Submissions are written to `webapp/submissions/<timestamp>_<confirmationId>.json`, which is what makes
replay verifiable rather than merely plausible.

---

## Verifying a replay

`tools/diff-submissions.js` compares two submissions, ignoring the confirmation id and timestamp.

```bash
node tools/diff-submissions.js previous latest
```

```bash
node tools/diff-submissions.js CONF-ABC123 latest --expect personal.firstName=Bob --expect address.country=CA
```

With `--expect` pairs it becomes an assertion: every named field must hold that value in B, and **no
other field may differ**. Exit code 0 for pass, 1 for fail.

### Acceptance test, as run

| Test | Result |
|------|--------|
| Record a full 10-tab pass ending in a successful submit | 63 steps, all with candidates and field keys |
| Reload, replay verbatim, diff against the recorded submission | 63/63 steps, **IDENTICAL** on all 48 fields |
| Replay with a 13-key data file | 13 overrides applied; 16 fields changed = 13 overrides + 3 employer fields cascading from a different suggestion; **nothing else moved** |
| Batch-replay a 3-row file | 3 distinct submissions, each resolving a different employer through the slow lookup |
| Break a step's selectors | Stops at the right step, names the field, lists every selector tried, honours the timeout |
| Strip a control's `id` **and** `name`, then replay | Still found, via label text, with the correct value |
| Record a birthday, today's date, and today+45 | Only today's date marked dynamic; offsets recorded for the others |
| Age a recording 9 days, then replay it | Dynamic field became **today**, ignoring the stale literal; birthday and future date untouched |
| Same recording with dynamic dates switched off | Stale literal restored — the toggle works |
| Data row overriding a dynamic date field | Data wins, as designed |
| Record 16 steps stopping short of submit, then replay | 16/16 replayed, **nothing submitted** — safe to rehearse |
| Append the submit click to that recording | Added as `s17`, ids unique, timeline still increasing |
| Reload and replay the extended 17-step recording | Submitted successfully |
| Route on a `<select>` across 4 values | Read the visible text and chose the right recording each time; unknown value correctly matched nothing |
| 8 category-matching cases | Specificity, case/whitespace, exact vs contains vs startsWith, duplicates flagged ambiguous, empty never matches — all pass |
| Pick a tab, a checkbox, and the submit button | All three captured, and **none of them activated** |

---

## Testing the engines without loading the extension

`webapp/public/harness.js` loads the extension's selector/recorder/player straight into the page, so the
parts most likely to be wrong can be iterated on in a normal tab. In the browser console:

```js
await FRHarness.load()
await FRHarness.recordFullPass('my-recording.json')   // scripts all 10 tabs, saves to recordings/
location.reload()
await FRHarness.load()
await FRHarness.replay('my-recording.json')                          // verbatim
await FRHarness.replay('my-recording.json', { row: { 'personal.firstName': 'Bob' } })

// appending, the same way the popup's Append button does it
const rec = await FRHarness.loadRecording('my-recording.json')
const session = FRHarness.appendTo(rec)
await FRHarness.helpers.click('#submitBtn')
session.stop()
await FRHarness.save('my-recording.json', rec)
```

This relies on two dev-only server routes — `/ext/*` (serves the extension source to the page) and
`/api/dev/write|read` (confined to `recordings/`). They exist for the harness only; the extension
itself never uses them.

The message-passing shell — popup, service worker, content-script injection — is *not* covered by the
harness and has to be tested by loading the extension. Use **Check page connection** in the popup
footer to confirm the content script is live on the current tab.

---

## Design notes

**The service worker owns all state.** The popup's JavaScript is destroyed the moment the popup closes,
which is the first thing that happens after you press Record. MV3 workers get evicted too, so state is
mirrored to `chrome.storage.local`. This is also why replay options are persisted rather than read off
the popup's DOM — the keyboard shortcut has no popup to read from.

**Fills go through the native value setter** (`Object.getOwnPropertyDescriptor(proto,'value').set`)
before dispatching `input`+`change`. A plain `el.value = x` is invisible to React and Vue. The test form
is vanilla, but the real target usually isn't.

**Recording is opt-in per tab.** The extension requests `<all_urls>` so it works on your real target
without a manifest edit, but nothing is captured until you press Record on a specific tab. Narrow
`host_permissions` in `extension/manifest.json` if you'd rather it couldn't reach anything else.

**Saved recordings are mirrored to disk on purpose.** Browser extension storage is easy to lose — it
goes when the extension is removed, it is tied to one profile, and it is a LevelDB blob you cannot open
in an editor. A recording you took the trouble to name should outlive all of that.

---

## Known limits

- **No shadow DOM, iframes, or custom non-`<select>` dropdown widgets.** Deliberately out of scope for v1.
- **No file uploads** — the recorder marks a file input as unsupported rather than pretending.
- **Autocomplete suggestions are matched by text, then by position.** If a data-driven run searches for
  something that returns *fewer* results than the recording, a "click the 2nd suggestion" step has
  nothing to hit and fails with a clear error. Recording a click on the *first* suggestion is the robust
  habit.
- **Replay does not drive navigation.** `navigate` steps are recorded and skipped. Single-page flows only.
- **Dynamic dates are date-only.** A time-of-day in a `datetime-local` is preserved verbatim, not shifted.
  `dd/mm/yyyy` text inputs and `<input type="month">` are left literal rather than guessed at.
- **Cross-field cascades follow from the steps, not the data.** Overriding `employer.employerSearch`
  changes the resolved employer name/EIN/city too, because replay re-runs the lookup. That is usually
  what you want, but it means one data key can move several submitted fields.
- Full replay of the 63-step recording takes ~17s, most of it in `settle()`. Correctness over speed;
  the quiet window is the tunable if you need it faster.
