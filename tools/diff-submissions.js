'use strict';

/**
 * Compares two submissions written by the test server.
 *
 *   node tools/diff-submissions.js <a> <b> [--expect key=value ...]
 *
 * `a` and `b` are either full filenames from webapp/submissions/ or the
 * confirmation ids inside them. `latest` and `previous` also work.
 *
 * confirmationId and receivedAt always differ and are ignored. Anything else
 * that differs is reported, and any --expect pair is checked against `b`.
 *
 * Exit code 0 means the comparison matched expectations, 1 means it did not.
 */

const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'webapp', 'submissions');

function listFiles() {
  if (!fs.existsSync(DIR)) return [];
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort().reverse();
}

function resolveFile(token) {
  const files = listFiles();
  if (!files.length) throw new Error('No submissions in webapp/submissions/.');

  if (token === 'latest') return files[0];
  if (token === 'previous') {
    if (files.length < 2) throw new Error('Need at least two submissions for "previous".');
    return files[1];
  }
  const exact = files.find((f) => f === token);
  if (exact) return exact;

  const byConf = files.find((f) => f.toLowerCase().includes(token.toLowerCase()));
  if (byConf) return byConf;

  throw new Error(`No submission matching "${token}". Available: ${files.slice(0, 8).join(', ')}`);
}

const read = (file) => JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
const norm = (v) => JSON.stringify(v);

function diffFields(a, b) {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const changed = [];

  keys.forEach((k) => {
    const av = norm(a[k]);
    const bv = norm(b[k]);
    if (av !== bv) changed.push({ key: k, from: a[k], to: b[k] });
  });

  return changed;
}

function parseExpectations(argv) {
  const expects = {};
  argv.forEach((arg, i) => {
    if (arg !== '--expect') return;
    const pair = argv[i + 1];
    if (!pair) return;
    const eq = pair.indexOf('=');
    if (eq === -1) return;
    expects[pair.slice(0, eq)] = pair.slice(eq + 1);
  });
  return expects;
}

function main() {
  const args = process.argv.slice(2);
  const positional = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--expect');

  const aToken = positional[0] || 'previous';
  const bToken = positional[1] || 'latest';

  const aFile = resolveFile(aToken);
  const bFile = resolveFile(bToken);
  const a = read(aFile);
  const b = read(bFile);

  console.log(`A: ${aFile}  (${a.confirmationId})`);
  console.log(`B: ${bFile}  (${b.confirmationId})`);
  console.log('');

  const changed = diffFields(a.fields, b.fields);
  const expects = parseExpectations(args);
  const expectedKeys = new Set(Object.keys(expects));

  if (!changed.length) {
    console.log('IDENTICAL — every field matches.');
  } else {
    console.log(`${changed.length} field(s) differ:`);
    changed.forEach(({ key, from, to }) => {
      const tag = expectedKeys.has(key) ? 'expected' : 'UNEXPECTED';
      console.log(`  [${tag}] ${key}`);
      console.log(`      A: ${norm(from)}`);
      console.log(`      B: ${norm(to)}`);
    });
  }

  let failed = false;

  // Every --expect key must actually hold the value we asked for in B.
  Object.entries(expects).forEach(([key, want]) => {
    const got = norm(b.fields[key]);
    const wantNorm = norm(want);
    const matches = got === wantNorm || String(b.fields[key]) === want;
    if (!matches) {
      console.log(`\nEXPECTATION FAILED: ${key} should be ${want} but is ${got}`);
      failed = true;
    }
  });

  // And nothing outside the expected set should have moved.
  const unexpected = changed.filter((c) => !expectedKeys.has(c.key));
  if (expectedKeys.size && unexpected.length) {
    console.log(`\n${unexpected.length} field(s) changed that were not in --expect.`);
    failed = true;
  }
  if (!expectedKeys.size && changed.length) {
    failed = true;
  }

  console.log(failed ? '\nRESULT: FAIL' : '\nRESULT: PASS');
  process.exit(failed ? 1 : 0);
}

try {
  main();
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(2);
}
