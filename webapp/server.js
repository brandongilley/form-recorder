'use strict';

/**
 * Zero-dependency test server for the form recorder/replayer.
 *
 *   node webapp/server.js            -> http://localhost:5173
 *
 * Endpoints:
 *   GET  /api/lookup?q=...           deliberately slow (700-1000ms) employer search
 *   POST /api/submit                 validates, writes submissions/<ts>.json, returns confirmationId
 *   GET  /api/submissions/latest     read back the most recent submission
 *   GET  /api/submissions            list submission filenames (newest first)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 5173;
const PUBLIC_DIR = path.join(__dirname, 'public');
const SUBMISSIONS_DIR = path.join(__dirname, 'submissions');
const EXTENSION_DIR = path.join(__dirname, '..', 'extension');
const RECORDINGS_DIR = path.join(__dirname, '..', 'recordings');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// ---------------------------------------------------------------------------
// Fake employer "database"
// ---------------------------------------------------------------------------

const EMPLOYERS = [
  { id: 'E-1001', name: 'Northwind Traders', ein: '81-4402913', industry: 'Wholesale', city: 'Seattle, WA' },
  { id: 'E-1002', name: 'Northgate Logistics', ein: '47-2210984', industry: 'Transportation', city: 'Tacoma, WA' },
  { id: 'E-1003', name: 'Contoso Pharmaceuticals', ein: '13-9922014', industry: 'Healthcare', city: 'Boston, MA' },
  { id: 'E-1004', name: 'Contoso Aerospace', ein: '13-8871200', industry: 'Manufacturing', city: 'Wichita, KS' },
  { id: 'E-1005', name: 'Fabrikam Industrial', ein: '55-1029384', industry: 'Manufacturing', city: 'Detroit, MI' },
  { id: 'E-1006', name: 'Fabrikam Digital', ein: '55-6677001', industry: 'Software', city: 'Austin, TX' },
  { id: 'E-1007', name: 'Adventure Works Outfitters', ein: '92-3311457', industry: 'Retail', city: 'Denver, CO' },
  { id: 'E-1008', name: 'Tailspin Toys', ein: '30-7781234', industry: 'Consumer Goods', city: 'Portland, OR' },
  { id: 'E-1009', name: 'Wide World Importers', ein: '66-1123998', industry: 'Wholesale', city: 'Miami, FL' },
  { id: 'E-1010', name: 'Woodgrove Bank', ein: '04-5567123', industry: 'Financial Services', city: 'Charlotte, NC' },
  { id: 'E-1011', name: 'Litware Analytics', ein: '88-2201773', industry: 'Software', city: 'Chicago, IL' },
  { id: 'E-1012', name: 'Proseware Medical', ein: '19-4432881', industry: 'Healthcare', city: 'Rochester, MN' },
  { id: 'E-1013', name: 'Lucerne Publishing', ein: '27-9987341', industry: 'Media', city: 'New York, NY' },
  { id: 'E-1014', name: 'Trey Research', ein: '71-3345667', industry: 'Research', city: 'Palo Alto, CA' },
  { id: 'E-1015', name: 'Graphic Design Institute', ein: '35-1178654', industry: 'Education', city: 'Providence, RI' },
];

const REQUIRED_KEYS = [
  'personal.firstName',
  'personal.lastName',
  'personal.dob',
  'contact.email',
  'employer.employerName',
  'employment.status',
  'address.country',
  'review.consent',
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function readBody(req, limitBytes = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serveStatic(req, res, pathname) {
  // /ext/* exposes the extension's content scripts to the page. This exists so
  // the selector/recorder/player engines can be exercised in a plain tab,
  // without loading the unpacked extension. Development convenience only.
  const fromExtension = pathname.startsWith('/ext/');
  const baseDir = fromExtension ? EXTENSION_DIR : PUBLIC_DIR;
  const rel = fromExtension
    ? pathname.slice('/ext/'.length)
    : (pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
  const filePath = path.join(baseDir, rel);

  // Prevent path traversal out of the directory we meant to serve.
  if (!filePath.startsWith(baseDir + path.sep) && filePath !== baseDir) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendText(res, 404, `Not found: ${pathname}`);
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      // No caching: we edit these files constantly during development.
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
}

function listSubmissions() {
  if (!fs.existsSync(SUBMISSIONS_DIR)) return [];
  return fs
    .readdirSync(SUBMISSIONS_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse();
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

async function handleLookup(url, res) {
  const q = (url.searchParams.get('q') || '').trim();

  // The whole point of this endpoint: it is slow enough that a replayer which
  // does not wait for it will click on a suggestion list that isn't there yet.
  await sleep(700 + Math.floor(Math.random() * 300));

  if (q.length < 3) {
    sendJson(res, 200, { query: q, results: [] });
    return;
  }

  const needle = q.toLowerCase();
  const results = EMPLOYERS.filter((e) => e.name.toLowerCase().includes(needle)).slice(0, 5);
  sendJson(res, 200, { query: q, results });
}

async function handleSubmit(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch (err) {
    sendJson(res, 400, { ok: false, error: `Invalid JSON body: ${err.message}` });
    return;
  }

  const fields = payload && typeof payload.fields === 'object' && payload.fields ? payload.fields : null;
  if (!fields) {
    sendJson(res, 400, { ok: false, error: 'Body must be { fields: {...} }' });
    return;
  }

  const missing = REQUIRED_KEYS.filter((k) => {
    const v = fields[k];
    return v === undefined || v === null || v === '' || v === false;
  });
  if (missing.length) {
    sendJson(res, 422, { ok: false, error: 'Missing required fields', missing });
    return;
  }

  const receivedAt = new Date();
  const confirmationId = `CONF-${receivedAt.getTime().toString(36).toUpperCase()}`;
  const record = { confirmationId, receivedAt: receivedAt.toISOString(), fields };

  fs.mkdirSync(SUBMISSIONS_DIR, { recursive: true });
  const stamp = receivedAt.toISOString().replace(/[:.]/g, '-');
  const filename = `${stamp}_${confirmationId}.json`;
  fs.writeFileSync(path.join(SUBMISSIONS_DIR, filename), JSON.stringify(record, null, 2), 'utf8');

  console.log(`[submit] ${confirmationId} -> submissions/${filename} (${Object.keys(fields).length} fields)`);
  sendJson(res, 200, { ok: true, confirmationId, file: filename, receivedAt: record.receivedAt });
}

/**
 * Dev-only: lets the in-page test harness write a recording or data file into
 * recordings/ without going through the extension's download flow. Confined to
 * that directory; not part of what the extension needs.
 */
async function handleDevWrite(url, req, res) {
  const name = (url.searchParams.get('name') || '').trim();
  if (!/^[a-z0-9._-]+\.json$/i.test(name)) {
    sendJson(res, 400, { ok: false, error: 'name must be a simple *.json filename' });
    return;
  }

  let body;
  try {
    body = JSON.parse(await readBody(req, 20_000_000));
  } catch (err) {
    sendJson(res, 400, { ok: false, error: `Invalid JSON: ${err.message}` });
    return;
  }

  fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
  const filePath = path.join(RECORDINGS_DIR, name);
  fs.writeFileSync(filePath, JSON.stringify(body, null, 2), 'utf8');
  console.log(`[dev-write] recordings/${name}`);
  sendJson(res, 200, { ok: true, file: `recordings/${name}` });
}

function handleDevRead(url, res) {
  const name = (url.searchParams.get('name') || '').trim();
  if (!/^[a-z0-9._-]+\.json$/i.test(name)) {
    sendJson(res, 400, { ok: false, error: 'name must be a simple *.json filename' });
    return;
  }
  const filePath = path.join(RECORDINGS_DIR, name);
  if (!fs.existsSync(filePath)) { sendJson(res, 404, { ok: false, error: 'not found' }); return; }
  sendJson(res, 200, { ok: true, content: JSON.parse(fs.readFileSync(filePath, 'utf8')) });
}

function handleLatestSubmission(res) {
  const files = listSubmissions();
  if (!files.length) {
    sendJson(res, 404, { ok: false, error: 'No submissions yet' });
    return;
  }
  const raw = fs.readFileSync(path.join(SUBMISSIONS_DIR, files[0]), 'utf8');
  sendJson(res, 200, { ok: true, file: files[0], record: JSON.parse(raw) });
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;

  try {
    if (pathname === '/api/lookup' && req.method === 'GET') return await handleLookup(url, res);
    if (pathname === '/api/submit' && req.method === 'POST') return await handleSubmit(req, res);
    if (pathname === '/api/submissions/latest' && req.method === 'GET') return handleLatestSubmission(res);
    if (pathname === '/api/dev/write' && req.method === 'POST') return await handleDevWrite(url, req, res);
    if (pathname === '/api/dev/read' && req.method === 'GET') return handleDevRead(url, res);
    if (pathname === '/api/submissions' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, files: listSubmissions() });
    }
    if (pathname.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'Unknown endpoint' });

    return serveStatic(req, res, pathname);
  } catch (err) {
    console.error('[error]', err);
    sendJson(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
  }
});

server.listen(PORT, () => {
  console.log(`Form test app running at http://localhost:${PORT}`);
  console.log(`Submissions are written to ${SUBMISSIONS_DIR}`);
});
