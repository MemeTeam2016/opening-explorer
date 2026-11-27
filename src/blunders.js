// Blunders view: evaluate every position of the chosen games with Stockfish (via the local
// server) and list your moves that lost more than the threshold.
import { Chess } from 'chess.js';
import { fmtDuration } from './analysis.js';
import { selectGames, collectMoves, findBlunders, MATE } from './blunders-core.js';

const $ = (id) => document.getElementById(id);
const TIME_CLASSES = ['bullet', 'blitz', 'rapid', 'classical', 'daily'];
const TIME_NAMES = { bullet: 'Bullet', blitz: 'Blitz', rapid: 'Rapid', classical: 'Classical', daily: 'Daily' };
const SHOW_STEP = 100;
const API_VERSION = 5; // must match serve.mjs
const MIN_SECONDS = 0.1;
const MAX_SECONDS = 600;
const LOOKUP_CHUNK = 20000;

const fmtInt = (n) => n.toLocaleString('en-US');
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Score from my side (centipawns, mates as ±MATE) -> "+1.20", "−0.40", "#3", "#−2", "Mate".
function fmtScore(s, e) {
  if (e.over === 'checkmate') return s > 0 ? 'Mate' : 'Mated';
  if (e.over === 'stalemate') return '½';
  if (Math.abs(s) >= MATE - 10000) {
    const n = Math.round((MATE - Math.abs(s)) / 10);
    return s > 0 ? `#${n}` : `#−${n}`;
  }
  const v = s / 100;
  return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(2);
}

function fmtDrop(d) {
  return d >= MATE - 10000 ? 'mate' : '−' + (d / 100).toFixed(1);
}

function evalClass(s) {
  if (s <= -300) return 'bad3';
  if (s <= -150) return 'bad2';
  if (s <= -60) return 'bad1';
  if (s >= 150) return 'good2';
  if (s >= 60) return 'good1';
  return 'even';
}

function scoreText(g) {
  if (g.result === 'draw') return '1/2-1/2';
  return (g.result === 'win') === (g.myColor === 'white') ? '1-0' : '0-1';
}

// UCI best move in `fen` -> SAN, or the UCI text if it can't be converted.
function uciToSan(fen, uci) {
  if (!uci) return '';
  try {
    const m = new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    return m ? m.san : uci;
  } catch { return uci; }
}

const moveLabel = (ply, san) => `${Math.floor(ply / 2) + 1}${ply % 2 ? '…' : '.'} ${san}`;

// Link to the game, at the position before the move where the site supports it (Lichess).
const gameLink = (g, ply) => (g.source === 'lichess' ? `${g.url}#${ply}` : g.url);

export function initBlunders({ games, prefs, savePrefs, onExplore }) {
  const bl = (prefs.bl = {
    color: 'both', seconds: 1, threshold: 3, cap: true, source: 'all', time: TIME_CLASSES.slice(),
    mode: 'last', from: '', to: '', last: 50, sort: 'drop', skip: 5,
    ...(prefs.bl || {}),
  });
  if (!(Number.isFinite(bl.seconds) && bl.seconds > 0)) bl.seconds = 1;
  if (!(Number.isFinite(bl.threshold) && bl.threshold > 0)) bl.threshold = 3;
  if (!(Number.isFinite(bl.last) && bl.last >= 1)) bl.last = 50;
  if (!(Number.isInteger(bl.skip) && bl.skip >= 0)) bl.skip = 5;
  const movetime = () => Math.round(bl.seconds * 1000);
  const newestFirst = games.map((_, i) => i).sort((a, b) => (games[a].date < games[b].date ? 1 : games[a].date > games[b].date ? -1 : b - a));

  let server = null;
  let sel = []; // selected game indices
  let col = { fens: [], moves: [] };
  let range = { first: '', last: '' };
  let evals = {}; // fen -> entry (White POV)
  let job = null;
  let jobNext = 0; // results already fetched for job.fens[0 .. jobNext)
  let pollTimer = null;
  let lookupSeq = 0;
  let shown = SHOW_STEP;
  let result = { blunders: [], checked: 0, missing: 0 };

  const mine = (j) => !!(j && j.meta && j.meta.kind === 'blunders');
  const running = () => job && job.status === 'running';

  // ---------- selection ----------
  function compute() {
    sel = selectGames(games, bl, newestFirst);
    col = collectMoves(games, sel, bl.skip);
    range = { first: '', last: '' };
    for (const gi of sel) {
      const d = games[gi].day;
      if (!range.first || d < range.first) range.first = d;
      if (!range.last || d > range.last) range.last = d;
    }
    shown = SHOW_STEP;
    // Evals are only kept if searched at least as long as now asked: drop the rest.
    const mt = movetime();
    for (const f in evals) if (evals[f].movetime < mt) delete evals[f];
  }

  const pendingFens = () => col.fens.filter((f) => !evals[f]);

  // ---------- server ----------
  async function api(path, body) {
    const res = await fetch(path, body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : undefined);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function lookup() {
    if (!server || server.outdated) return;
    const seq = ++lookupSeq;
    const fens = pendingFens();
    try {
      for (let i = 0; i < fens.length; i += LOOKUP_CHUNK) {
        const r = await api('/api/lookup', { fens: fens.slice(i, i + LOOKUP_CHUNK), movetime: movetime() });
        if (seq !== lookupSeq) return;
        Object.assign(evals, r.evals);
      }
    } catch { /* server went away */ }
    if (seq === lookupSeq) { analyze(); renderAll(); }
  }

  async function connect() {
    if (location.protocol === 'file:') { renderEngine(); return; }
    try {
      const s = await api('/api/status');
      const sec = (ms, dflt) => (Number.isFinite(ms) ? ms / 1000 : dflt);
      server = { engine: s.engine, outdated: s.apiVersion !== API_VERSION, min: sec(s.minMovetime, MIN_SECONDS), max: sec(s.maxMovetime, MAX_SECONDS) };
      $('bl-seconds').min = server.min;
      $('bl-seconds').max = server.max;
    } catch { server = null; }
    renderEngine();
    if (!server || server.outdated) { renderAll(); return; }
    try {
      // First ask without results, to see whose job it is.
      const { job: j } = await api('/api/job?from=1000000000');
      job = j;
      jobNext = 0;
      if (mine(j) && j.status === 'running') {
        // Picking up a run that is still going: show its selection.
        Object.assign(bl, j.meta.opts);
        savePrefs();
        syncForm();
        compute();
      }
      if (j && j.status === 'running') startPolling();
    } catch { /* ignore */ }
    analyze();
    renderAll();
    lookup();
  }

  function startPolling() {
    clearInterval(pollTimer);
    pollTimer = setInterval(poll, 1500);
    poll();
  }

  async function poll() {
    try {
      const prevId = job && job.id;
      let { job: j } = await api(`/api/job?from=${mine(job) ? jobNext : 1000000000}`);
      if (j && mine(j) && (j.id !== prevId || !mine(job))) {
        // A different job than the one we were following: fetch its results from the start.
        ({ job: j } = await api('/api/job?from=0'));
        jobNext = 0;
      }
      job = j;
      if (j && mine(j) && j.results) {
        Object.assign(evals, j.results);
        jobNext = j.next ?? jobNext;
      }
      if (!j || j.status !== 'running') clearInterval(pollTimer);
    } catch {
      clearInterval(pollTimer);
      job = job && { ...job, status: 'error', error: 'Lost connection to the local server.' };
    }
    analyze();
    renderProgress();
    renderSummary();
    renderResults();
  }

  async function start() {
    $('bl-confirm').hidden = true;
    const fens = pendingFens();
    try {
      const r = await api('/api/job', { fens, meta: { kind: 'blunders', opts: { ...bl } }, movetime: movetime() });
      job = r.job;
      jobNext = 0;
      startPolling();
    } catch (e) {
      alert(`Could not start: ${e.message}`);
    }
    renderAll();
  }

  async function stop() {
    try { job = (await api('/api/job/stop', {})).job; } catch { /* ignore */ }
    poll();
  }

  function analyze() {
    result = findBlunders(games, col, evals, { threshold: bl.threshold, cap: bl.cap ? 10 : 0 });
  }

  // ---------- rendering ----------
  function renderEngine() {
    const el = $('bl-engine');
    if (location.protocol === 'file:') {
      el.innerHTML = 'Finding blunders needs the local server, because a page opened from disk can’t run Stockfish. Double-click <b>Open Analysis.cmd</b> (or run <code>npm run serve</code> and open <a href="http://localhost:5175">localhost:5175</a>).';
      el.className = 'an-engine warn';
    } else if (!server) {
      el.textContent = 'Can’t reach the local server. Is it still running?';
      el.className = 'an-engine warn';
    } else if (server.outdated) {
      el.innerHTML = 'The local server is from an older version of this tool. Close the <b>Open Analysis</b> window (or stop <code>npm run serve</code>), start it again, then reload this page.';
      el.className = 'an-engine warn';
    } else if (!server.engine || !server.engine.ok) {
      el.innerHTML = 'Stockfish wasn’t found. Put it in the <code>engine</code> folder or set <code>"stockfish"</code> in config.json, then restart the server.';
      el.className = 'an-engine warn';
    } else {
      el.textContent = server.engine.name;
      el.className = 'an-engine muted';
    }
  }

  function syncForm() {
    for (const b of document.querySelectorAll('[data-bl-color]')) b.classList.toggle('on', b.dataset.blColor === bl.color);
    for (const b of document.querySelectorAll('[data-bl-source]')) b.classList.toggle('on', b.dataset.blSource === bl.source);
    for (const b of document.querySelectorAll('[data-bl-time]')) b.classList.toggle('on', bl.time.includes(b.dataset.blTime));
    for (const b of document.querySelectorAll('[data-bl-mode]')) {
      const on = b.dataset.blMode === bl.mode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', String(on));
    }
    for (const el of document.querySelectorAll('[data-bl-only]')) el.hidden = el.dataset.blOnly !== bl.mode;
    $('bl-seconds').value = bl.seconds;
    $('bl-threshold').value = bl.threshold;
    $('bl-skip').value = bl.skip;
    $('bl-cap').checked = bl.cap;
    $('bl-from').value = bl.from;
    $('bl-to').value = bl.to;
    $('bl-from').max = bl.to || '';
    $('bl-to').min = bl.from || '';
    $('bl-last').value = bl.last;
    $('bl-sort').value = bl.sort;
    // The threshold, cap and sort only change how results are read, so they stay usable.
    const locked = running();
    for (const el of document.querySelectorAll('#bl-form [data-bl-lock]')) el.disabled = locked;
  }

  function renderSummary() {
    const n = sel.length;
    let txt;
    if (bl.mode === 'last') {
      txt = n < bl.last ? `Only <b>${fmtInt(n)}</b> games match these filters` : `Your last <b>${fmtInt(n)}</b> games`;
    } else {
      txt = `<b>${fmtInt(n)}</b> games`;
    }
    if (n) {
      txt += ` <span class="muted">(${range.first} to ${range.last})</span>`;
      txt += ` · <b>${fmtInt(col.moves.length)}</b> of your moves${bl.skip ? ` after move ${bl.skip}` : ''} · <b>${fmtInt(col.fens.length)}</b> different positions`;
    }
    $('bl-summary').innerHTML = txt;

    const p = pendingFens().length;
    const sec = bl.seconds;
    const est = p * sec;
    const done = col.fens.length - p;
    $('bl-est').innerHTML = !n ? ''
      : p === 0 ? 'All of these positions are already analyzed.'
      : `Estimated time: <b>${fmtDuration(est)}</b> <span class="muted">(${fmtInt(p)} positions × ${sec} s${done ? `; ${fmtInt(done)} already analyzed` : ''})</span>`;
    const canRun = !!(server && !server.outdated && server.engine && server.engine.ok) && p > 0 && !running();
    $('bl-run').disabled = !canRun;
    $('bl-go').textContent = `Start · about ${fmtDuration(est)}`;
    $('bl-confirm-text').innerHTML = `Stockfish will analyze <b>${fmtInt(p)}</b> positions from <b>${fmtInt(n)}</b> games, ${sec} s each. Estimated time: <b>${fmtDuration(est)}</b>. Blunders appear as soon as both sides of a move are analyzed. You can stop at any time; finished positions are kept.`;
    if (!canRun) $('bl-confirm').hidden = true;
  }

  function renderProgress() {
    const el = $('bl-progress');
    if (job && !mine(job)) {
      el.hidden = job.status !== 'running';
      $('bl-bar').style.width = (job.total ? (100 * job.done) / job.total : 0) + '%';
      $('bl-progress-text').textContent = `The Analysis tab is running Stockfish (${fmtInt(job.done)} of ${fmtInt(job.total)} positions). Wait for it to finish or stop it there.`;
      $('bl-stop').hidden = true;
      syncForm();
      return;
    }
    if (!job || (job.status !== 'running' && !job.done && job.status !== 'error')) { el.hidden = true; return; }
    el.hidden = false;
    $('bl-bar').style.width = (job.total ? (100 * job.done) / job.total : 0) + '%';
    const left = (job.total - job.done) * (job.movetime / 1000);
    const elapsed = ((job.finishedAt || Date.now()) - job.startedAt) / 1000;
    $('bl-progress-text').textContent = {
      running: `Analyzing… ${fmtInt(job.done)} of ${fmtInt(job.total)} positions · ${fmtDuration(elapsed)} elapsed · about ${fmtDuration(left)} left`,
      done: `Finished: ${fmtInt(job.total)} positions in ${fmtDuration(elapsed)}`,
      stopped: `Stopped after ${fmtInt(job.done)} of ${fmtInt(job.total)} positions`,
      error: `Error: ${job.error || 'unknown'}`,
    }[job.status];
    $('bl-stop').hidden = job.status !== 'running';
    syncForm();
  }

  function sorted() {
    const rows = result.blunders.slice();
    const date = (r) => games[r.gi].date;
    if (bl.sort === 'newest') rows.sort((a, b) => (date(a) < date(b) ? 1 : date(a) > date(b) ? -1 : a.ply - b.ply));
    else if (bl.sort === 'oldest') rows.sort((a, b) => (date(a) > date(b) ? 1 : date(a) < date(b) ? -1 : a.ply - b.ply));
    else if (bl.sort === 'time') {
      const o = (r) => TIME_CLASSES.indexOf(games[r.gi].timeClass);
      rows.sort((a, b) => o(a) - o(b) || b.drop - a.drop);
    } else rows.sort((a, b) => b.drop - a.drop || (date(a) < date(b) ? 1 : -1));
    return rows;
  }

  // "Blitz 12 in 30 games · Rapid 3 in 20 games": blunders per time control, among games
  // whose moves are all analyzed.
  function breakdown() {
    const per = new Map(); // timeClass -> { games, moves, blunders }
    const complete = new Set();
    const partial = new Set();
    for (const m of col.moves) {
      if (evals[col.fens[m.before]] && evals[col.fens[m.after]]) complete.add(m.gi); else partial.add(m.gi);
    }
    for (const gi of partial) complete.delete(gi);
    for (const gi of complete) {
      const t = games[gi].timeClass;
      if (!per.has(t)) per.set(t, { games: 0, blunders: 0 });
      per.get(t).games++;
    }
    for (const b of result.blunders) { const p = per.get(games[b.gi].timeClass); if (p && complete.has(b.gi)) p.blunders++; }
    return TIME_CLASSES.filter((t) => per.has(t)).map((t) => {
      const p = per.get(t);
      return `<span class="bl-stat"><b>${TIME_NAMES[t]}</b> ${fmtInt(p.blunders)} in ${fmtInt(p.games)} game${p.games === 1 ? '' : 's'} <span class="muted">(${(p.blunders / p.games).toFixed(2)} per game)</span></span>`;
    }).join('');
  }

  function renderResults() {
    const { blunders, checked, missing } = result;
    $('bl-results').hidden = !checked;
    if (!checked) return;
    const pawns = `${bl.threshold} pawn${bl.threshold === 1 ? '' : 's'}`;
    $('bl-results-head').textContent = `${fmtInt(blunders.length)} blunder${blunders.length === 1 ? '' : 's'} (moves that lost more than ${pawns}) in ${fmtInt(checked)} analyzed moves`
      + (missing ? ` · ${fmtInt(missing)} moves not analyzed yet` : '');
    $('bl-breakdown').innerHTML = breakdown();
    const rows = sorted();
    $('bl-body').innerHTML = rows.slice(0, shown).map((b, i) => {
      const g = games[b.gi];
      const san = g.moves.split(' ')[b.ply];
      const best = uciToSan(col.fens[b.before], b.eb.best);
      const k = `${b.gi}:${b.ply}`;
      return `<tr>
        <td class="an-rank">${i + 1}</td>
        <td class="bl-drop">${fmtDrop(b.drop)}</td>
        <td class="bl-evals"><span class="ev ${evalClass(b.scoreBefore)}">${fmtScore(b.scoreBefore, b.eb)}</span><span class="muted bl-arrow">→</span><span class="ev ${evalClass(b.scoreAfter)}">${fmtScore(b.scoreAfter, b.ea)}</span></td>
        <td class="an-best"><b>${escapeHtml(moveLabel(b.ply, san))}</b></td>
        <td class="an-best">${best && best !== san ? escapeHtml(best) : '<span class="muted">—</span>'}</td>
        <td class="bl-game"><a class="game ${g.result}" href="${escapeHtml(gameLink(g, b.ply))}" target="_blank" rel="noopener noreferrer"><span class="score">${scoreText(g)}</span>
          <span class="g-opp">${g.myColor === 'white' ? '⚪' : '⚫'} ${escapeHtml(g.opponent || '?')}${g.oppRating ? ` <span class="muted">${g.oppRating}</span>` : ''}</span>
          <span class="muted">${g.day} · ${g.timeClass} · ${g.source === 'lichess' ? 'Lichess' : 'chess.com'}</span></a></td>
        <td><button class="ghost an-explore" data-board="${k}" title="Show the position before this move on the board">Board</button></td>
      </tr>`;
    }).join('') || `<tr><td colspan="7" class="muted">No blunders so far.</td></tr>`;
    $('bl-more').hidden = rows.length <= shown;
    $('bl-more').textContent = `Show more (${fmtInt(rows.length - shown)} left)`;
  }

  function renderAll() {
    syncForm();
    renderSummary();
    renderProgress();
    renderResults();
  }

  function changed() {
    savePrefs();
    compute();
    analyze();
    $('bl-confirm').hidden = true;
    renderAll();
    lookup();
  }

  function reread() {
    savePrefs();
    analyze();
    shown = SHOW_STEP;
    renderAll();
  }

  // ---------- events ----------
  for (const b of document.querySelectorAll('[data-bl-color]')) b.onclick = () => { bl.color = b.dataset.blColor; changed(); };
  for (const b of document.querySelectorAll('[data-bl-source]')) b.onclick = () => { bl.source = b.dataset.blSource; changed(); };
  for (const b of document.querySelectorAll('[data-bl-time]')) {
    b.onclick = () => {
      const t = b.dataset.blTime;
      bl.time = bl.time.includes(t) ? bl.time.filter((x) => x !== t) : bl.time.concat(t);
      changed();
    };
  }
  for (const b of document.querySelectorAll('[data-bl-mode]')) b.onclick = () => { bl.mode = b.dataset.blMode; changed(); };
  $('bl-seconds').addEventListener('change', () => {
    const v = Number($('bl-seconds').value);
    const lo = server ? server.min : MIN_SECONDS;
    const hi = server ? server.max : MAX_SECONDS;
    const clamped = Math.min(hi, Math.max(lo, Math.round(v * 10) / 10));
    if ($('bl-seconds').value !== '' && Number.isFinite(clamped)) bl.seconds = clamped;
    evals = {}; // only evals searched at least this long count: look them up again
    changed();
  });
  $('bl-threshold').addEventListener('change', () => {
    const v = Number($('bl-threshold').value);
    if ($('bl-threshold').value !== '' && Number.isFinite(v) && v > 0) bl.threshold = Math.min(100, Math.round(v * 10) / 10);
    reread();
  });
  $('bl-skip').addEventListener('change', () => {
    const v = Math.round(Number($('bl-skip').value));
    if ($('bl-skip').value !== '' && Number.isFinite(v)) bl.skip = Math.min(200, Math.max(0, v));
    changed();
  });
  $('bl-cap').addEventListener('change', () => { bl.cap = $('bl-cap').checked; reread(); });
  $('bl-sort').addEventListener('change', () => { bl.sort = $('bl-sort').value; shown = SHOW_STEP; renderResults(); savePrefs(); });
  const onDate = () => {
    bl.from = $('bl-from').value;
    bl.to = $('bl-to').value;
    if (bl.from && bl.to && bl.from > bl.to) [bl.from, bl.to] = [bl.to, bl.from];
    changed();
  };
  $('bl-from').addEventListener('change', onDate);
  $('bl-to').addEventListener('change', onDate);
  $('bl-date-clear').onclick = () => { bl.from = bl.to = ''; changed(); };
  $('bl-last').addEventListener('change', () => {
    const v = Math.round(Number($('bl-last').value));
    if ($('bl-last').value !== '' && Number.isFinite(v)) bl.last = Math.min(100000, Math.max(1, v));
    changed();
  });
  $('bl-run').onclick = () => { $('bl-confirm').hidden = false; $('bl-go').focus(); };
  $('bl-cancel').onclick = () => { $('bl-confirm').hidden = true; };
  $('bl-go').onclick = start;
  $('bl-stop').onclick = stop;
  $('bl-more').onclick = () => { shown += SHOW_STEP; renderResults(); };
  $('bl-body').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-board]');
    if (!btn) return;
    const [gi, ply] = btn.dataset.board.split(':').map(Number);
    const g = games[gi];
    onExplore(g.myColor, g.moves.split(' ').slice(0, ply));
  });

  compute();
  analyze();
  renderAll();
  connect();

  return { refresh: renderAll, reconnect: connect, get state() { return { sel, col, evals, result }; }, uciToSan };
}
