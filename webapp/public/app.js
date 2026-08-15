'use strict';

/**
 * Test form behaviour: tab navigation, conditional reveals, the slow employer
 * lookup, the asset repeater, validation and submit.
 *
 * Kept intentionally framework-free so the DOM the recorder sees is exactly the
 * DOM written in index.html.
 */

const form = document.getElementById('app');

/**
 * A few controls deliberately have no `name` and a generated-looking id, so the
 * extension's selector engine has to fall back to label association. The app
 * keeps the id -> key mapping here in JS rather than in the DOM, so there is no
 * stable attribute for the recorder to cheat with.
 */
const UNSTABLE_KEYS = {
  'ctl-2264': 'contact.phone',
  'ctl-8471': 'income.bonus',
  'ctl-3390': 'prefs.comments',
};

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

const tabs = Array.from(document.querySelectorAll('.tab'));
const panels = Array.from(document.querySelectorAll('.panel'));

function showTab(name) {
  tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
  panels.forEach((p) => { p.hidden = p.dataset.panel !== name; });
  if (name === 'review') renderSummary();
  window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
}

tabs.forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
form.addEventListener('click', (e) => {
  const next = e.target.closest('.next');
  if (next) showTab(next.dataset.next);
});

// ---------------------------------------------------------------------------
// Conditional reveals
// ---------------------------------------------------------------------------

form.addEventListener('change', (e) => {
  const el = e.target;

  if (el.name === 'status') {
    document.getElementById('selfEmployedBlock').hidden = el.value !== 'self-employed';
  }
  if (el.id === 'otherIncome') {
    document.getElementById('otherIncomeBlock').hidden = !el.checked;
  }
  if (el.id === 'hasLife') {
    document.getElementById('lifeBlock').hidden = !el.checked;
  }
  if (el.id === 'hasHealth') {
    document.getElementById('healthBlock').hidden = !el.checked;
  }
  if (el.id === 'country') {
    populateStates(el.value);
  }
});

const riskInput = document.getElementById('riskTolerance');
const riskOut = document.getElementById('riskOut');
riskInput.addEventListener('input', () => { riskOut.textContent = riskInput.value; });

// ---------------------------------------------------------------------------
// Country -> state dependent select
// ---------------------------------------------------------------------------

const REGIONS = {
  US: [['CA', 'California'], ['NY', 'New York'], ['TX', 'Texas'], ['WA', 'Washington'], ['IL', 'Illinois'], ['FL', 'Florida']],
  CA: [['ON', 'Ontario'], ['QC', 'Quebec'], ['BC', 'British Columbia'], ['AB', 'Alberta']],
  GB: [['ENG', 'England'], ['SCT', 'Scotland'], ['WLS', 'Wales'], ['NIR', 'Northern Ireland']],
  AU: [['NSW', 'New South Wales'], ['VIC', 'Victoria'], ['QLD', 'Queensland'], ['WA', 'Western Australia']],
};

function populateStates(country) {
  const sel = document.getElementById('state');
  const list = REGIONS[country];
  sel.innerHTML = '';

  if (!list) {
    sel.appendChild(new Option('— select a country first —', ''));
    sel.disabled = true;
    return;
  }
  sel.appendChild(new Option('— select —', ''));
  list.forEach(([value, label]) => sel.appendChild(new Option(label, value)));
  sel.disabled = false;
}

// ---------------------------------------------------------------------------
// Employer lookup (deliberately slow)
// ---------------------------------------------------------------------------

const searchInput = document.getElementById('employerSearch');
const spinner = document.getElementById('employerSpinner');
const resultsList = document.getElementById('employerResults');
const statusEl = document.getElementById('employerStatus');
const resolvedRow = document.getElementById('employerResolved');

let searchTimer = null;
let searchSeq = 0;

searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();

  if (q.length < 3) {
    hideResults();
    statusEl.textContent = q.length ? 'Type at least 3 characters…' : '';
    return;
  }
  // Debounce keystrokes, then run the slow query.
  searchTimer = setTimeout(() => runSearch(q), 250);
});

async function runSearch(q) {
  const seq = ++searchSeq;
  spinner.hidden = false;
  searchInput.setAttribute('aria-busy', 'true');
  statusEl.textContent = 'Searching the employer directory…';

  try {
    const res = await fetch(`/api/lookup?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    if (seq !== searchSeq) return; // a newer query superseded this one
    renderResults(data.results || []);
  } catch (err) {
    statusEl.textContent = `Lookup failed: ${err.message}`;
    hideResults();
  } finally {
    if (seq === searchSeq) {
      spinner.hidden = true;
      searchInput.removeAttribute('aria-busy');
    }
  }
}

function renderResults(results) {
  resultsList.innerHTML = '';

  if (!results.length) {
    hideResults();
    statusEl.textContent = 'No matching employers.';
    return;
  }

  results.forEach((r) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.dataset.employerId = r.id;
    li.innerHTML = `<div class="r-name"></div><div class="r-meta"></div>`;
    li.querySelector('.r-name').textContent = r.name;
    li.querySelector('.r-meta').textContent = `${r.industry} · ${r.city} · EIN ${r.ein}`;
    li.addEventListener('click', () => selectEmployer(r));
    resultsList.appendChild(li);
  });

  resultsList.hidden = false;
  searchInput.setAttribute('aria-expanded', 'true');
  statusEl.textContent = `${results.length} match${results.length === 1 ? '' : 'es'} — choose one.`;
}

function hideResults() {
  resultsList.hidden = true;
  resultsList.innerHTML = '';
  searchInput.setAttribute('aria-expanded', 'false');
}

function selectEmployer(r) {
  document.getElementById('employerName').value = r.name;
  document.getElementById('employerEin').value = r.ein;
  document.getElementById('employerCity').value = r.city;
  resolvedRow.hidden = false;
  hideResults();
  statusEl.textContent = `Selected ${r.name}.`;
  clearError(searchInput);
}

// ---------------------------------------------------------------------------
// Asset repeater
// ---------------------------------------------------------------------------

const assetRows = document.getElementById('assetRows');
let assetSeq = 0;

const ASSET_TYPES = [
  ['property', 'Property'],
  ['vehicle', 'Vehicle'],
  ['savings', 'Savings account'],
  ['investment', 'Investment account'],
  ['other', 'Other'],
];

function addAssetRow() {
  const i = assetSeq++;
  const tr = document.createElement('tr');
  tr.className = 'asset-row';
  tr.dataset.index = String(i);

  const tdType = document.createElement('td');
  const sel = document.createElement('select');
  sel.name = `assetType${i}`;
  sel.setAttribute('aria-label', `Asset ${i + 1} type`);
  sel.appendChild(new Option('— select —', ''));
  ASSET_TYPES.forEach(([v, l]) => sel.appendChild(new Option(l, v)));
  tdType.appendChild(sel);

  const tdValue = document.createElement('td');
  const val = document.createElement('input');
  val.type = 'number';
  val.name = `assetValue${i}`;
  val.min = '0';
  val.step = '100';
  val.setAttribute('aria-label', `Asset ${i + 1} value`);
  tdValue.appendChild(val);

  const tdDesc = document.createElement('td');
  const desc = document.createElement('input');
  desc.type = 'text';
  desc.name = `assetDesc${i}`;
  desc.autocomplete = 'off';
  desc.setAttribute('aria-label', `Asset ${i + 1} description`);
  tdDesc.appendChild(desc);

  const tdAct = document.createElement('td');
  const rm = document.createElement('button');
  rm.type = 'button';
  rm.className = 'link';
  rm.textContent = 'Remove';
  rm.setAttribute('aria-label', `Remove asset ${i + 1}`);
  rm.addEventListener('click', () => tr.remove());
  tdAct.appendChild(rm);

  tr.append(tdType, tdValue, tdDesc, tdAct);
  assetRows.appendChild(tr);
}

document.getElementById('ctl-5518').addEventListener('click', addAssetRow);

// ---------------------------------------------------------------------------
// Value collection
// ---------------------------------------------------------------------------

/** Returns the `panel.key` name for a control, or null if it isn't collected. */
function keyFor(el) {
  if (UNSTABLE_KEYS[el.id]) return UNSTABLE_KEYS[el.id];
  const panel = el.closest('.panel');
  if (!panel || !el.name) return null;
  if (/^asset(Type|Value|Desc)\d+$/.test(el.name)) return null; // handled as rows
  return `${panel.dataset.panel}.${el.name}`;
}

function collect() {
  const fields = {};

  form.querySelectorAll('input, select, textarea').forEach((el) => {
    const key = keyFor(el);
    if (!key) return;

    if (el.type === 'checkbox') {
      // Several checkboxes sharing a name form a multi-value group.
      const group = form.querySelectorAll(`input[type="checkbox"][name="${el.name}"]`);
      if (group.length > 1) {
        fields[key] = Array.from(group).filter((c) => c.checked).map((c) => c.value);
      } else {
        fields[key] = el.checked;
      }
    } else if (el.type === 'radio') {
      if (el.checked) fields[key] = el.value;
      else if (!(key in fields)) fields[key] = '';
    } else if (el.multiple) {
      fields[key] = Array.from(el.selectedOptions).map((o) => o.value);
    } else {
      fields[key] = el.value;
    }
  });

  fields['assets.rows'] = Array.from(assetRows.querySelectorAll('tr.asset-row')).map((tr) => ({
    type: tr.querySelector('select').value,
    value: tr.querySelector('input[type="number"]').value,
    description: tr.querySelector('input[type="text"]').value,
  }));

  return fields;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function labelTextFor(el) {
  if (el.id) {
    const lab = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    if (lab) return lab.textContent.replace('*', '').trim();
  }
  const wrapping = el.closest('label');
  if (wrapping) return wrapping.textContent.replace('*', '').trim();
  const legend = el.closest('fieldset')?.querySelector('legend');
  if (legend) return legend.textContent.replace('*', '').trim();
  return el.name || el.id;
}

function setError(el, message) {
  el.setAttribute('aria-invalid', 'true');
  const host = el.closest('.field') || el.closest('fieldset') || el.parentElement;
  let node = host.querySelector('.field-error');
  if (!node) {
    node = document.createElement('p');
    node.className = 'field-error';
    host.appendChild(node);
  }
  node.textContent = message;
}

function clearError(el) {
  el.removeAttribute('aria-invalid');
  const host = el.closest('.field') || el.closest('fieldset') || el.parentElement;
  host?.querySelector('.field-error')?.remove();
}

function validate() {
  const problems = [];
  form.querySelectorAll('[aria-invalid]').forEach(clearError);
  tabs.forEach((t) => t.classList.remove('has-error'));

  const flag = (el, message) => {
    setError(el, message);
    problems.push({ panel: el.closest('.panel')?.dataset.panel, message });
  };

  form.querySelectorAll('[data-required]').forEach((el) => {
    if (el.type === 'radio') {
      const checked = form.querySelector(`input[name="${el.name}"]:checked`);
      if (!checked) flag(el, `${labelTextFor(el)} is required.`);
    } else if (el.type === 'checkbox') {
      if (!el.checked) flag(el, `${labelTextFor(el)} is required.`);
    } else if (!el.value.trim()) {
      flag(el, `${labelTextFor(el)} is required.`);
    }
  });

  // Employer must be resolved through the lookup, not just typed.
  if (!document.getElementById('employerName').value.trim()) {
    flag(searchInput, 'Select an employer from the directory results.');
  }

  const email = document.getElementById('email');
  if (email.value.trim() && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.value.trim())) {
    flag(email, 'Enter a valid email address.');
  }

  const dob = document.getElementById('dob');
  if (dob.value && new Date(dob.value) > new Date()) {
    flag(dob, 'Date of birth cannot be in the future.');
  }

  const from = document.getElementById('availFrom');
  const to = document.getElementById('availTo');
  if (from.value && to.value && to.value <= from.value) {
    flag(to, '"Available until" must be after "Available from".');
  }

  problems.forEach((p) => {
    document.querySelector(`.tab[data-tab="${p.panel}"]`)?.classList.add('has-error');
  });

  return problems;
}

// ---------------------------------------------------------------------------
// Review summary
// ---------------------------------------------------------------------------

const SUMMARY_SECTIONS = [
  ['Personal', 'personal'],
  ['Contact', 'contact'],
  ['Employer', 'employer'],
  ['Employment', 'employment'],
  ['Income', 'income'],
  ['Address', 'address'],
  ['Assets', 'assets'],
  ['Insurance', 'insurance'],
  ['Preferences', 'prefs'],
];

function renderSummary() {
  const fields = collect();
  const box = document.getElementById('summary');
  box.innerHTML = '';

  SUMMARY_SECTIONS.forEach(([title, prefix]) => {
    const entries = Object.entries(fields)
      .filter(([k]) => k.startsWith(`${prefix}.`))
      .filter(([, v]) => !(v === '' || v === false || (Array.isArray(v) && !v.length)));

    const h = document.createElement('h4');
    h.textContent = title;
    box.appendChild(h);

    if (!entries.length) {
      const p = document.createElement('p');
      p.className = 'empty';
      p.textContent = 'Nothing entered.';
      box.appendChild(p);
      return;
    }

    const dl = document.createElement('dl');
    entries.forEach(([k, v]) => {
      const dt = document.createElement('dt');
      dt.textContent = k.slice(prefix.length + 1);
      const dd = document.createElement('dd');
      dd.textContent = Array.isArray(v)
        ? v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : x)).join(', ')
        : String(v);
      dl.append(dt, dd);
    });
    box.appendChild(dl);
  });
}

// Keep the review tab honest while the user edits earlier tabs.
form.addEventListener('change', () => {
  if (!document.getElementById('panel-review').hidden) renderSummary();
});

// ---------------------------------------------------------------------------
// Submit
// ---------------------------------------------------------------------------

const errorBox = document.getElementById('errorBox');
const errorList = document.getElementById('errorList');
const receipt = document.getElementById('receipt');
const submitBtn = document.getElementById('submitBtn');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  receipt.hidden = true;

  const problems = validate();
  if (problems.length) {
    errorList.innerHTML = '';
    problems.forEach((p) => {
      const li = document.createElement('li');
      li.textContent = `${p.panel}: ${p.message}`;
      errorList.appendChild(li);
    });
    errorBox.hidden = false;
    return;
  }
  errorBox.hidden = true;

  submitBtn.disabled = true;
  submitBtn.textContent = 'Submitting…';
  form.setAttribute('aria-busy', 'true');

  try {
    const res = await fetch('/api/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: collect() }),
    });
    const data = await res.json();

    if (!res.ok || !data.ok) {
      errorList.innerHTML = '';
      const li = document.createElement('li');
      li.textContent = data.error + (data.missing ? `: ${data.missing.join(', ')}` : '');
      errorList.appendChild(li);
      errorBox.hidden = false;
      return;
    }

    document.getElementById('confirmationId').textContent = data.confirmationId;
    document.getElementById('receiptFile').textContent = data.file;
    receipt.hidden = false;
  } catch (err) {
    errorList.innerHTML = `<li>Network error: ${err.message}</li>`;
    errorBox.hidden = false;
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Submit application';
    form.removeAttribute('aria-busy');
  }
});

// Start with one asset row so the tab isn't empty on first visit.
addAssetRow();
