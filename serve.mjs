// Local server for the explorer plus the Stockfish analysis API.
//   npm run serve            -> http://localhost:5175
//   node serve.mjs --open    -> also opens it in your browser
// Opening index.html from disk works for exploring; analysis needs this server, because a
// web page can't start Stockfish by itself.
//
// Environment (mainly for testing): PORT, EXPLORER_DATA_DIR (where games.js and
// evals.json live), EXPLORER_CONFIG (path of config.json). The page chooses the seconds
// per position for each run.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpus } from 'node:os';
import { Engine, findStockfish, hashForMovetime } from './engine.mjs';
import { createTactics } from './tactics.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const dataDir = process.env.EXPLORER_DATA_DIR || join(root, 'data');
const port = Number(process.env.PORT) || 5175;
// Bump when the API changes, so an open page can tell that this server is out of date.
const API_VERSION = 6;
const DEFAULT_MOVETIME = 10000;
const MIN_MOVETIME = 100;
const MAX_MOVETIME = 600000; // 10 minutes per position
const MAX_JOB_POSITIONS = 500000;
const clampMovetime = (ms) => {
  const n = Math.round(Number(ms));
  return Number.isFinite(n) ? Math.min(MAX_MOVETIME, Math.max(MIN_MOVETIME, n)) : DEFAULT_MOVETIME;
};
const evalsPath = join(dataDir, 'evals.json');

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const files = {
  '/index.html': join(root, 'index.html'),
  '/dist/app.js': join(root, 'dist/app.js'),
  '/dist/app.css': join(root, 'dist/app.css'),
  '/data/games.js': join(dataDir, 'games.js'),
};

// ---------- engine + eval cache ----------
let config = {};
const configPath = process.env.EXPLORER_CONFIG || join(root, 'config.json');
try { config = JSON.parse(readFileSync(configPath, 'utf8')); } catch { /* optional */ }
const enginePath = findStockfish(config.stockfish, root);
const engine = enginePath ? new Engine(enginePath) : null;
// A small second engine for the Tactics board's live analysis, so it answers right away
// even while a long analysis or the tactics scan is running.
const liveEngine = enginePath ? new Engine(enginePath, { threads: 4, hash: 128 }) : null;

// evals.json only ever grows: one entry per position (FEN without move counters).
let evals = { version: 1, entries: {} };
// The file gets large once every move of many games is analyzed, so it's written at most
// every few seconds during a run (and always when a run ends).
const SAVE_EVERY = 5000;
let saveTimer = null;
let lastSave = 0;
function saveSoon() {
  if (saveTimer) return;
  const wait = Math.max(0, SAVE_EVERY - (Date.now() - lastSave));
  saveTimer = setTimeout(saveEvals, wait);
}
if (existsSync(evalsPath)) {
  evals = JSON.parse(readFileSync(evalsPath, 'utf8')); // a damaged file stops the server rather than being replaced
  evals.entries ||= {};
}
function saveEvals() {
  clearTimeout(saveTimer);
  saveTimer = null;
  lastSave = Date.now();
  mkdirSync(dataDir, { recursive: true });
  const tmp = evalsPath + '.tmp';
  writeFileSync(tmp, JSON.stringify(evals));
  renameSync(tmp, evalsPath);
}
const posKey = (fen) => fen.split(' ').slice(0, 4).join(' ');
// An eval counts if it was searched at least as long as asked for.
const cached = (fen, movetime) => {
  const e = evals.entries[posKey(fen)];
  return e && e.movetime >= movetime ? e : null;
};
const FEN_RE = /^[pnbrqkPNBRQK1-8]+(\/[pnbrqkPNBRQK1-8]+){7} [wb] (-|[KQkq]{1,4}) (-|[a-h][36]) \d{1,3} \d{1,4}$/;

// ---------- usernames (config.json) ----------
const USER_RE = /^[A-Za-z0-9_-]{1,50}$/;

function readConfig() {
  if (!existsSync(configPath)) return {};
  return JSON.parse(readFileSync(configPath, 'utf8')); // a damaged file is reported, never replaced
}

// Updates only the username lists; other settings (like "stockfish") are kept as they are.
function saveUsernames(chesscom, lichess) {
  const cfg = readConfig();
  cfg.chesscom = chesscom;
  cfg.lichess = lichess;
  const tmp = configPath + '.tmp';
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
  renameSync(tmp, configPath);
}

function cleanNames(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const n of list) {
    if (typeof n !== 'string') return null;
    const t = n.trim();
    if (!t) continue;
    if (!USER_RE.test(t)) return null;
    if (!out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out;
}

// ---------- downloading new games (runs download.mjs) ----------
let dl = null;

function dlView() {
  if (!dl) return null;
  return { status: dl.status, log: dl.log, added: dl.added, startedAt: dl.startedAt, finishedAt: dl.finishedAt, code: dl.code };
}

function startDownload() {
  const run = { status: 'running', log: [], added: null, startedAt: Date.now(), finishedAt: null, code: null };
  dl = run;
  const child = spawn(process.execPath, [join(root, 'download.mjs')], {
    cwd: root,
    env: { ...process.env, EXPLORER_DATA_DIR: dataDir, EXPLORER_CONFIG: configPath },
    windowsHide: true,
  });
  let buf = '';
  const onData = (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      run.log.push(line);
      const m = line.match(/^Added (\d+) new games/);
      if (m) run.added = Number(m[1]);
    }
    if (run.log.length > 1000) run.log.splice(0, run.log.length - 1000);
  };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (e) => { run.log.push(`Could not start the downloader: ${e.message}`); });
  child.on('close', (code) => {
    if (buf) run.log.push(buf);
    run.code = code;
    run.status = code === 0 ? 'done' : 'error';
    run.finishedAt = Date.now();
  });
}

// ---------- the job (one at a time) ----------
let job = null;

// `from`: only include results for the job's positions from that index on (positions are
// analyzed in order, so a page that already has the first N can ask for the rest).
function jobView(full, from = 0) {
  if (!job) return null;
  const v = {
    id: job.id, status: job.status, total: job.fens.length, done: job.done, fromCache: job.fromCache,
    startedAt: job.startedAt, finishedAt: job.finishedAt, movetime: job.movetime, hash: job.hash,
    threads: engine?.threads ?? null, error: job.error || null,
  };
  if (full) {
    v.meta = job.meta;
    v.results = {};
    v.from = Math.max(0, Math.min(job.fens.length, from | 0));
    v.next = job.done;
    for (let i = v.from; i < job.fens.length; i++) { const f = job.fens[i]; const e = cached(f, job.movetime); if (e) v.results[f] = e; }
  }
  return v;
}

async function runJob() {
  const j = job;
  try {
    await engine.setHash(j.hash); // more memory for longer searches
    for (const fen of j.fens) {
      if (j.status !== 'running') break;
      if (cached(fen, j.movetime)) { j.done++; continue; }
      const r = await engine.analyze(fen, j.movetime);
      if (j.status !== 'running') break; // stopped mid-search: don't keep a half-finished result
      // Only a longer search replaces an existing eval of the same position.
      const old = evals.entries[posKey(fen)];
      if (!old || old.movetime < j.movetime) {
        evals.entries[posKey(fen)] = { ...r, movetime: j.movetime, engine: engine.name, at: new Date().toISOString() };
      }
      saveSoon();
      j.done++;
    }
    if (j.status === 'running') j.status = 'done';
  } catch (e) {
    j.status = 'error';
    j.error = e.message;
  }
  if (saveTimer) saveEvals();
  j.finishedAt = Date.now();
}

// ---------- tactics (scan in tactics.mjs) + live analysis ----------
// Threads for the tactics scan (one single-thread Stockfish each): "tacticsThreads" in
// config.json, default 10, never more than the computer has.
const TACTICS_THREADS = Math.max(1, Math.min(cpus().length, Math.round(Number(config.tacticsThreads)) || 10));
const tactics = createTactics({ dataDir, enginePath, busy: () => !!(job && job.status === 'running'), workers: TACTICS_THREADS });

// One live search at a time; a newer request stops the one in progress.
let live = Promise.resolve();
let liveSeq = 0;
function liveSearch(fen, multipv, movetime) {
  const my = ++liveSeq;
  liveEngine.stop();
  live = live.catch(() => {}).then(async () => {
    if (my !== liveSeq) return null; // a newer request is already waiting
    return liveEngine.search(fen, { movetime, multipv });
  });
  return live.then((r) => (my === liveSeq ? r : null));
}

// ---------- http ----------
function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readJson(req, limit = 20e6) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > limit) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

// Only this page may use the API: blocks other websites (and DNS rebinding) from driving it.
function allowed(req) {
  const hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
  if (!hosts.has(req.headers.host)) return false;
  const origin = req.headers.origin;
  if (origin && !hosts.has(origin.replace(/^http:\/\//, ''))) return false;
  if (req.method === 'POST' && !String(req.headers['content-type'] || '').startsWith('application/json')) return false;
  return true;
}

async function api(req, res, path, query) {
  if (!allowed(req)) return send(res, 403, { error: 'forbidden' });
  if (path === '/api/status' && req.method === 'GET') {
    if (engine && !engine.name) { try { await engine.start(); } catch { /* reported below */ } }
    return send(res, 200, {
      engine: engine ? { name: engine.name, ok: !!engine.name } : null,
      apiVersion: API_VERSION, defaultMovetime: DEFAULT_MOVETIME, minMovetime: MIN_MOVETIME, maxMovetime: MAX_MOVETIME,
      cachedPositions: Object.keys(evals.entries).length, job: jobView(false),
    });
  }
  if (path === '/api/lookup' && req.method === 'POST') {
    const { fens, movetime } = await readJson(req, 80e6);
    if (!Array.isArray(fens)) return send(res, 400, { error: 'fens must be an array' });
    const mt = clampMovetime(movetime ?? DEFAULT_MOVETIME);
    const out = {};
    for (const f of fens) { if (typeof f === 'string') { const e = cached(f, mt); if (e) out[f] = e; } }
    return send(res, 200, { evals: out, movetime: mt });
  }
  if (path === '/api/job' && req.method === 'GET') return send(res, 200, { job: jobView(true, Number(query.get('from')) || 0) });
  if (path === '/api/job' && req.method === 'POST') {
    if (!engine) return send(res, 503, { error: 'Stockfish not found' });
    if (job && job.status === 'running') return send(res, 409, { error: 'An analysis is already running' });
    const { fens, meta, movetime } = await readJson(req, 80e6);
    const mt = clampMovetime(movetime ?? DEFAULT_MOVETIME);
    if (!Array.isArray(fens) || !fens.length) return send(res, 400, { error: 'no positions' });
    if (!fens.every((f) => typeof f === 'string' && FEN_RE.test(f))) return send(res, 400, { error: 'bad FEN' });
    const unique = [...new Set(fens)];
    if (unique.length > MAX_JOB_POSITIONS) return send(res, 400, { error: `Too many positions (${unique.length}); at most ${MAX_JOB_POSITIONS} per run.` });
    job = {
      id: Date.now().toString(36), status: 'running', fens: unique, done: 0, meta: meta ?? null, movetime: mt, hash: hashForMovetime(mt),
      fromCache: unique.filter((f) => cached(f, mt)).length, startedAt: Date.now(), finishedAt: null,
    };
    runJob();
    return send(res, 200, { job: jobView(false) });
  }
  if (path === '/api/config' && req.method === 'GET') {
    let cfg;
    try { cfg = readConfig(); } catch (e) { return send(res, 500, { error: `config.json can't be read: ${e.message}` }); }
    return send(res, 200, { chesscom: [].concat(cfg.chesscom || []), lichess: [].concat(cfg.lichess || []) });
  }
  if (path === '/api/config' && req.method === 'POST') {
    const body = await readJson(req, 1e5);
    const chesscom = cleanNames(body.chesscom);
    const lichess = cleanNames(body.lichess);
    if (!chesscom || !lichess) return send(res, 400, { error: 'Usernames may only contain letters, digits, _ and -.' });
    try { saveUsernames(chesscom, lichess); } catch (e) { return send(res, 500, { error: `Couldn't save config.json: ${e.message}` }); }
    return send(res, 200, { chesscom, lichess });
  }
  if (path === '/api/download' && req.method === 'GET') return send(res, 200, { download: dlView() });
  if (path === '/api/download' && req.method === 'POST') {
    if (dl && dl.status === 'running') return send(res, 409, { error: 'A download is already running' });
    startDownload();
    return send(res, 200, { download: dlView() });
  }
  if (path === '/api/tactics' && req.method === 'GET') {
    const from = Math.max(0, Number(query.get('from')) || 0);
    return send(res, 200, { ...tactics.view(), from, list: tactics.puzzles(from) });
  }
  if (path === '/api/tactics/new' && req.method === 'GET') return send(res, 200, { newGames: tactics.newGames(), scanned: tactics.scannedKeys() });
  if (path === '/api/tactics/scan' && req.method === 'POST') {
    const { action, keys } = await readJson(req, 10e6);
    if (action === 'stop') return send(res, 200, tactics.stop());
    if (keys != null && !(Array.isArray(keys) && keys.every((k) => typeof k === 'string'))) return send(res, 400, { error: 'keys must be a list of game keys' });
    if (action !== 'start') return send(res, 400, { error: 'action must be start or stop' });
    if (!engine) return send(res, 503, { error: 'Stockfish not found' });
    try { return send(res, 200, await tactics.start(keys ?? undefined)); } catch (e) { return send(res, 409, { error: e.message }); }
  }
  if (path === '/api/eval' && req.method === 'POST') {
    if (!liveEngine) return send(res, 503, { error: 'Stockfish not found' });
    const { fen, multipv, movetime } = await readJson(req, 1e4);
    if (typeof fen !== 'string' || !FEN_RE.test(fen)) return send(res, 400, { error: 'bad FEN' });
    const mpv = Math.min(5, Math.max(1, Number(multipv) || 3));
    const mt = Math.min(10000, Math.max(100, Number(movetime) || 2000));
    const r = await liveSearch(fen, mpv, mt);
    return send(res, 200, r ? { fen, ...r } : { fen, superseded: true });
  }
  if (path === '/api/job/stop' && req.method === 'POST') {
    if (job && job.status === 'running') { job.status = 'stopped'; engine.stop(); }
    return send(res, 200, { job: jobView(false) });
  }
  return send(res, 404, { error: 'not found' });
}

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  let path = decodeURIComponent(url.pathname);
  try {
    if (path.startsWith('/api/')) return await api(req, res, path, url.searchParams);
    if (path === '/') path = '/index.html';
    const file = files[path];
    if (!file) { res.writeHead(404); res.end('Not found'); return; }
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': types[extname(path)] + '; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch (e) {
    if (!res.headersSent) send(res, path.startsWith('/api/') ? 400 : 404, { error: e.message });
  }
}).on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use: the server is probably already running in another window.`);
    console.error(`Use that one (open http://localhost:${port}), or close it and start this again.`);
  } else {
    console.error(`Server error: ${e.message}`);
  }
  process.exit(1);
}).listen(port, '127.0.0.1', () => {
  const url = `http://localhost:${port}`;
  console.log(`Opening Explorer: ${url}`);
  console.log(engine ? `Stockfish: ${enginePath}` : 'Stockfish not found: analysis is disabled (see README).');
  if (process.argv.includes('--open')) spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
});

process.on('SIGINT', () => { if (saveTimer) saveEvals(); tactics.flush(); engine?.quit(); liveEngine?.quit(); process.exit(0); });
