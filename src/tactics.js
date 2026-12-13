// Tactics view: puzzles from your own games (found by the server's tactics scan, see
// tactics.mjs). Find the one good move; a wrong move flashes an X and is taken back. Once
// solved, the board turns into an analysis board with live Stockfish lines, and Next picks
// another random puzzle.
import { Chessground } from 'chessground';
import { Chess } from 'chess.js';
import { fenFile } from './tactics-fen.js';

const $ = (id) => document.getElementById(id);
const API_VERSION = 6; // must match serve.mjs
const MATE = 100000;
const RECENT = 30; // don't repeat any of the last 30 puzzles
const SEEN_KEY = 'opening-explorer:tactics-seen';
const fmtInt = (n) => n.toLocaleString('en-US');
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const TIME_NAMES = { bullet: 'Bullet', blitz: 'Blitz', rapid: 'Rapid', classical: 'Classical', daily: 'Daily' };

// Centipawns from your side -> "+1.20", "−0.40", "#3", "#−2".
function fmtScore(s) {
  if (s == null) return '?';
  if (Math.abs(s) >= MATE - 10000) {
    const n = Math.round((MATE - Math.abs(s)) / 10);
    return s > 0 ? `#${n}` : `#−${n}`;
  }
  const v = s / 100;
  return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(2);
}
// Engine line (White's point of view) -> centipawns from `color`'s side.
function lineScore(l, color) {
  let s;
  if (l.mate != null) s = l.mate > 0 ? MATE - l.mate * 10 : -MATE - l.mate * 10;
  else s = l.cp ?? 0;
  return color === 'white' ? s : -s;
}
const uciMove = (u) => ({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
// SAN of a UCI move in a position ('' if it isn't legal there).
function sanOf(fen, uci) {
  try { return new Chess(fen).move(uciMove(uci)).san; } catch { return ''; }
}
// "12. Nxe5" / "12... Nxe5" for a SAN played at `ply` (0 = White's first move).
const numbered = (ply, san) => `${Math.floor(ply / 2) + 1}.${ply % 2 ? '..' : ''} ${san}`;

export function initTactics({ games = [], prefs, savePrefs }) {
  // gap: how much worse (centipawns) the next best move must be, so the solution is clearly the only good move
  // pick: which games to scan and to take puzzles from: 'all', 'last' (your last N games) or 'dates'
  prefs.tc = { color: 'both', missed: false, gap: 200, pick: 'all', last: 200, from: '', to: '', ...(prefs.tc || {}) };
  if (!['both', 'white', 'black'].includes(prefs.tc.color)) prefs.tc.color = 'both';
  if (![100, 200, 300].includes(prefs.tc.gap)) prefs.tc.gap = 200;
  if (!['all', 'last', 'dates'].includes(prefs.tc.pick)) prefs.tc.pick = 'all';
  if (!(Number.isInteger(prefs.tc.last) && prefs.tc.last >= 1)) prefs.tc.last = 200;

  // Games newest first, with their keys (as the server names them) and local days.
  const byNewest = games.map((g) => ({ key: `${g.source}:${g.id}`, date: g.date, day: g.day }))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  let picked = null; // Set of chosen game keys, or null for all games
  let pickedList = byNewest;
  let scannedKeys = null; // Set of keys the server has scanned (null until known)
  function computePick() {
    const t = prefs.tc;
    if (t.pick === 'last') pickedList = byNewest.slice(0, t.last);
    else if (t.pick === 'dates') pickedList = byNewest.filter((g) => (!t.from || g.day >= t.from) && (!t.to || g.day <= t.to));
    else pickedList = byNewest;
    picked = t.pick === 'all' ? null : new Set(pickedList.map((g) => g.key));
  }
  computePick();
  const toScan = () => (scannedKeys ? pickedList.filter((g) => !scannedKeys.has(g.key)) : null);

  let server = null; // { outdated } once connected
  let puzzles = [];
  let status = null;
  let newGames = null;
  let pollTimer = null;
  let cg = null;
  const recent = [];
  let seen = new Set();
  try { seen = new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || '[]')); } catch { /* ignore */ }
  const stats = { solved: 0, tried: 0 };

  // Current puzzle and board state.
  let p = null;
  let mode = 'idle'; // 'intro' (opponent's move animating) | 'puzzle' | 'solved'
  let wrong = 0;
  let hinted = false;
  let revealed = false;
  let timers = [];
  // Analysis line once solved: nodes[0] = before their move, nodes[1] = the puzzle, nodes[2..] = moves played
  let nodes = [];
  let cur = 0;
  const evalCache = new Map();
  let evalReq = 0;

  const later = (fn, ms) => timers.push(setTimeout(fn, ms));
  const clearTimers = () => { timers.forEach(clearTimeout); timers = []; };

  async function api(path, body) {
    const res = await fetch(path, body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : undefined);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  // ---------- board ----------
  function ensureBoard() {
    if (cg) return;
    cg = Chessground($('t-board'), {
      coordinates: true,
      animation: { enabled: true, duration: 200 },
      highlight: { lastMove: true, check: true },
      premovable: { enabled: false },
      draggable: { showGhost: true },
      movable: { free: false, showDests: true, events: { after: onUserMove } },
      drawable: { enabled: true },
    });
  }
  function dests(chess) {
    const map = new Map();
    for (const m of chess.moves({ verbose: true })) {
      if (!map.has(m.from)) map.set(m.from, []);
      map.get(m.from).push(m.to);
      // Castling can also be done by dropping the king on its rook (as on Lichess).
      if (m.flags.includes('k') || m.flags.includes('q')) map.get(m.from).push((m.flags.includes('k') ? 'h' : 'a') + m.from[1]);
    }
    return map;
  }
  function setBoard(fen, lastMove, movable) {
    const chess = new Chess(fen);
    const turn = chess.turn() === 'w' ? 'white' : 'black';
    cg.set({
      fen, turnColor: turn, check: chess.inCheck(), lastMove,
      movable: { color: movable ? (mode === 'solved' ? 'both' : turn) : undefined, dests: movable ? dests(chess) : new Map() },
    });
  }

  // ---------- picking a puzzle ----------
  function pool() {
    return puzzles.filter((x) => (!picked || picked.has(x.game))
      && (prefs.tc.color === 'both' || x.meta.myColor === prefs.tc.color)
      && (!prefs.tc.missed || x.played !== x.best)
      && x.bestScore - x.secondScore >= prefs.tc.gap);
  }
  function next() {
    const all = pool();
    if (!all.length) {
      clearTimers();
      p = null;
      mode = 'idle';
      evalReq++;
      if (cg) cg.set({ movable: { color: undefined, dests: new Map() } });
      render();
      return;
    }
    // Prefer puzzles you haven't solved yet, and never one of the last few.
    let cand = all.filter((x) => !recent.includes(x.id) && !seen.has(x.id));
    if (!cand.length) cand = all.filter((x) => !recent.includes(x.id));
    if (!cand.length) cand = all;
    load(cand[Math.floor(Math.random() * cand.length)]);
  }

  function load(puzzle) {
    clearTimers();
    if (promoDone) { $('t-promo').hidden = true; promoDone = null; }
    ensureBoard();
    p = puzzle;
    recent.push(p.id);
    if (recent.length > RECENT) recent.shift();
    mode = 'intro';
    evalReq++;
    wrong = 0;
    hinted = false;
    revealed = false;
    nodes = [{ fen: p.fenBefore, lastMove: undefined, san: null }];
    const after = new Chess(p.fenBefore);
    const m = after.move(uciMove(p.oppMove));
    nodes.push({ fen: after.fen(), lastMove: [m.from, m.to], san: m.san });
    cur = 0;
    p.oppSan = m.san;
    p.bestSan = sanOf(nodes[1].fen, p.best);
    hideX();
    cg.setAutoShapes([]);
    cg.set({ orientation: p.meta.myColor });
    setBoard(p.fenBefore, undefined, false);
    render();
    cg.redrawAll();
    later(() => {
      cur = 1;
      mode = 'puzzle';
      setBoard(nodes[1].fen, nodes[1].lastMove, true);
      render();
    }, 600);
  }

  // ---------- moves ----------
  function onUserMove(orig, dest) {
    if (!p) return;
    const fen = nodes[cur].fen;
    // A pawn reaching the last rank: ask which piece first.
    const piece = new Chess(fen).get(orig);
    if (piece && piece.type === 'p' && (dest[1] === '8' || dest[1] === '1')) {
      askPromotion(piece.color, (promo) => {
        if (!promo) { setBoard(fen, nodes[cur].lastMove, true); return; } // cancelled
        if (mode === 'puzzle') checkMove(orig, dest, promo);
        else if (mode === 'solved') explore(orig, dest, promo);
      });
      return;
    }
    if (mode === 'puzzle') return checkMove(orig, dest);
    if (mode === 'solved') return explore(orig, dest);
  }

  // Promotion chooser over the board: Queen, Rook, Bishop, Knight (Esc or a click outside cancels).
  let promoDone = null;
  function askPromotion(color, done) {
    const box = $('t-promo');
    const glyphs = color === 'w' ? { q: '♕', r: '♖', b: '♗', n: '♘' } : { q: '♛', r: '♜', b: '♝', n: '♞' };
    const names = { q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight' };
    box.innerHTML = Object.keys(glyphs).map((k) => `<button data-p="${k}" title="${names[k]}">${glyphs[k]}</button>`).join('');
    box.hidden = false;
    promoDone = (x) => { box.hidden = true; promoDone = null; done(x); };
    for (const b of box.querySelectorAll('button')) b.onclick = (e) => { e.stopPropagation(); promoDone(b.dataset.p); };
    box.querySelector('button').focus();
  }
  $('t-promo').onclick = (e) => { if (e.target === $('t-promo') && promoDone) promoDone(null); };

  function checkMove(orig, dest, promo) {
    const b = uciMove(p.best);
    // Castling: chessground may report king-takes-rook instead of the king's target square.
    const san = p.bestSan;
    const rookSq = san.startsWith('O-O') ? (san.startsWith('O-O-O') ? 'a' : 'h') + b.from[1] : null;
    if (orig === b.from && (dest === b.to || dest === rookSq) && (promo || null) === (b.promotion || null)) {
      if (wrong === 0 && !hinted) stats.solved++;
      stats.tried++;
      solve([b.from, b.to]);
      return;
    }
    wrong++;
    if (wrong === 1) stats.tried++;
    showX(dest);
    mode = 'busy';
    cg.set({ movable: { color: undefined, dests: new Map() } });
    later(() => {
      hideX();
      mode = 'puzzle';
      setBoard(nodes[1].fen, nodes[1].lastMove, true);
      render();
    }, 650);
    render();
  }

  function solve(lastMove) {
    const c = new Chess(nodes[1].fen);
    const m = c.move(uciMove(p.best));
    nodes = nodes.slice(0, 2).concat({ fen: c.fen(), lastMove: lastMove || [m.from, m.to], san: m.san });
    cur = 2;
    mode = 'solved';
    seen.add(p.id);
    try { localStorage.setItem(SEEN_KEY, JSON.stringify([...seen])); } catch { /* ignore */ }
    cg.setAutoShapes([]);
    setBoard(nodes[2].fen, nodes[2].lastMove, true);
    render();
    analyse();
  }

  function explore(orig, dest, promo) {
    const c = new Chess(nodes[cur].fen);
    const piece = c.get(orig);
    const target = c.get(dest);
    // King dropped on its own rook: castle to that side.
    if (piece && piece.type === 'k' && target && target.type === 'r' && target.color === piece.color) {
      dest = (dest[0] === 'h' ? 'g' : 'c') + dest[1];
    }
    let m;
    try { m = c.move({ from: orig, to: dest, promotion: promo || 'q' }); } catch { m = null; }
    if (!m) { goto(cur); return; }
    nodes = nodes.slice(0, cur + 1).concat({ fen: c.fen(), lastMove: [orig, dest], san: m.san });
    goto(cur + 1);
  }

  function goto(i) {
    if (mode !== 'solved') return;
    cur = Math.max(0, Math.min(nodes.length - 1, i));
    cg.setAutoShapes([]);
    setBoard(nodes[cur].fen, nodes[cur].lastMove, true);
    renderLine();
    analyse();
  }

  // ---------- X for a wrong move (as in the opening trainer) ----------
  function showX(sq) {
    const f = sq.charCodeAt(0) - 97;
    const r = Number(sq[1]) - 1;
    const white = p.meta.myColor === 'white';
    const x = $('t-wrong');
    x.style.left = `${(white ? f : 7 - f) * 12.5}%`;
    x.style.top = `${(white ? 7 - r : r) * 12.5}%`;
    x.hidden = false;
    x.classList.remove('flash');
    void x.offsetWidth; // restart the animation
    x.classList.add('flash');
    const shell = $('t-board-shell');
    shell.classList.remove('shake');
    void shell.offsetWidth;
    shell.classList.add('shake');
  }
  const hideX = () => { $('t-wrong').hidden = true; };

  // ---------- live analysis ----------
  async function analyse() {
    const fen = nodes[cur].fen;
    const id = ++evalReq;
    if (evalCache.has(fen)) { renderEval(evalCache.get(fen)); return; }
    renderEval(null);
    try {
      const r = await api('/api/eval', { fen, multipv: 3, movetime: 2000 });
      if (r.superseded || id !== evalReq) return;
      evalCache.set(fen, r);
      renderEval(r);
    } catch (e) {
      if (id === evalReq) $('t-lines').innerHTML = `<p class="muted">Engine unavailable: ${escapeHtml(e.message)}</p>`;
    }
  }

  function renderEval(r) {
    const color = p.meta.myColor;
    if (!r) {
      $('t-eval').textContent = '…';
      $('t-eval').className = 'ev even';
      $('t-lines').innerHTML = '<p class="muted">Stockfish is thinking…</p>';
      return;
    }
    if (r.over) {
      const mated = new Chess(nodes[cur].fen).turn() === 'w' ? 'white' : 'black';
      $('t-eval').textContent = r.over === 'checkmate' ? (mated === color ? 'Mated' : 'Mate') : '½';
      $('t-eval').className = 'ev even';
      $('t-lines').innerHTML = `<p class="muted">${r.over === 'checkmate' ? (mated === color ? 'Checkmate: you are mated.' : 'Checkmate: you win.') : 'Stalemate: a draw.'}</p>`;
      return;
    }
    const top = r.lines[0];
    const s = top ? lineScore(top, color) : null;
    $('t-eval').textContent = fmtScore(s);
    $('t-eval').className = `ev ${s == null ? 'even' : s >= 150 ? 'good2' : s >= 50 ? 'good1' : s > -50 ? 'even' : s > -150 ? 'bad1' : 'bad2'}`;
    $('t-depth').textContent = top ? `depth ${top.depth}` : '';
    const fen = nodes[cur].fen;
    $('t-lines').innerHTML = r.lines.map((l, i) => {
      const c = new Chess(fen);
      const sans = [];
      for (const u of l.pv.slice(0, 10)) {
        try { sans.push(c.move(uciMove(u)).san); } catch { break; }
      }
      const startPly = plyOf(fen);
      const txt = sans.map((san, j) => {
        const ply = startPly + j;
        return ply % 2 === 0 || j === 0 ? numbered(ply, san) : san;
      }).join(' ');
      return `<button class="t-line" data-i="${i}" title="Play ${escapeHtml(sans[0] || '')}"><span class="ev ${lineScore(l, color) >= 0 ? 'good1' : 'bad1'}">${fmtScore(lineScore(l, color))}</span><span class="t-pv">${escapeHtml(txt)}</span></button>`;
    }).join('');
    for (const b of $('t-lines').querySelectorAll('.t-line')) {
      b.onclick = () => {
        const u = r.lines[Number(b.dataset.i)].move;
        explore(u.slice(0, 2), u.slice(2, 4));
      };
    }
  }

  // Ply number of a position in the game: the puzzle position is ply p.ply; others follow from it.
  function plyOf(fen) {
    const i = nodes.findIndex((n) => n.fen === fen);
    return p.ply - 1 + (i < 0 ? 0 : i);
  }

  // ---------- rendering ----------
  function render() {
    renderScan();
    const any = puzzles.length > 0;
    $('t-main').hidden = !any;
    $('t-board-col').hidden = !p;
    $('t-filters').hidden = !any;
    const n = pool().length;
    $('t-fen').disabled = !n;
    $('t-fen').textContent = `Download ${n === 1 ? 'FEN' : 'FENs'}`;
    $('t-pool').textContent = any ? `${fmtInt(n)} puzzle${n === 1 ? '' : 's'}${n !== puzzles.length ? ` of ${fmtInt(puzzles.length)}` : ''}` : '';
    for (const b of document.querySelectorAll('#t-color button')) b.classList.toggle('on', b.dataset.c === prefs.tc.color);
    $('t-missed').classList.toggle('on', prefs.tc.missed);
    for (const b of document.querySelectorAll('#t-gap button')) b.classList.toggle('on', Number(b.dataset.gap) === prefs.tc.gap);
    if (!any) return;
    if (!p) {
      $('t-solved').hidden = true;
      $('t-puzzle').hidden = false;
      $('t-prompt').textContent = n ? '' : 'No puzzles match these filters.';
      $('t-context').innerHTML = '';
      $('t-actions').hidden = true;
      $('t-wrong-count').textContent = '';
      $('t-solved').hidden = true;
      $('t-controls').hidden = true;
      return;
    }
    $('t-controls').hidden = mode !== 'solved';
    const solved = mode === 'solved';
    $('t-puzzle').hidden = solved;
    $('t-solved').hidden = !solved;
    $('t-context').innerHTML = contextHtml();
    $('t-actions').hidden = solved;
    $('t-score').textContent = stats.tried ? `${stats.solved} of ${stats.tried} solved first try this session` : '';
    if (!solved) {
      const you = p.meta.myColor === 'white' ? 'White' : 'Black';
      $('t-prompt').innerHTML = mode === 'intro'
        ? `You play <b>${you}</b>. Your opponent is moving…`
        : `Your opponent played <b>${escapeHtml(numbered(p.ply - 1, p.oppSan))}</b>. Find the <b>only</b> good move.`;
      $('t-wrong-count').textContent = wrong ? `${wrong} wrong move${wrong === 1 ? '' : 's'}` : '';
      return;
    }
    $('t-result-head').textContent = revealed ? 'Solution' : wrong || hinted ? 'Solved' : 'Correct!';
    $('t-result-head').className = revealed ? 't-head' : 't-head ok';
    $('t-result-move').textContent = numbered(p.ply, p.bestSan);
    const secondSan = sanOf(nodes[1].fen, p.second);
    const playedSan = p.played ? sanOf(nodes[1].fen, p.played) : '';
    const rows = [
      [`Before ${escapeHtml(p.oppSan)}`, p.startScore],
      [`After ${escapeHtml(p.bestSan)} (the only move)`, p.bestScore],
      [`Next best, ${escapeHtml(secondSan || '?')}`, p.secondScore],
    ];
    $('t-facts').innerHTML = rows.map(([k, v]) => `<div class="t-fact"><span>${k}</span><span class="ev ${v >= 150 ? 'good2' : v >= 50 ? 'good1' : v > -50 ? 'even' : v > -150 ? 'bad1' : 'bad2'}">${fmtScore(v)}</span></div>`).join('');
    $('t-game-move').innerHTML = !p.played
      ? 'In the game, it ended before you moved.'
      : p.played === p.best
        ? `In the game you found it too: <b>${escapeHtml(playedSan)}</b>.`
        : `In the game you played <b>${escapeHtml(playedSan)}</b>${p.playedScore != null ? ` (${fmtScore(p.playedScore)})` : ''}.`;
    renderLine();
  }

  function contextHtml() {
    const m = p.meta;
    const site = m.source === 'lichess' ? 'Lichess' : 'chess.com';
    const date = m.date ? new Date(m.date).toLocaleDateString() : '';
    const vs = `${escapeHtml(m.opponent || '?')}${m.oppRating ? ` <span class="muted">(${m.oppRating})</span>` : ''}`;
    const res = { win: 'won', draw: 'drew', loss: 'lost' }[m.result] || '';
    // Before solving, don't give away how the game went.
    const extra = mode === 'solved' && res ? ` · you ${res}` : '';
    return `<span class="side-chip" data-color="${m.myColor}">${m.myColor === 'white' ? 'White' : 'Black'}</span>
      <span>vs ${vs}</span>
      <span class="muted">${TIME_NAMES[m.timeClass] || m.timeClass || ''} · ${date} · move ${Math.floor(p.ply / 2) + 1}${extra}</span>
      ${mode === 'solved' && m.url ? `<a href="${escapeHtml(m.source === 'lichess' ? `${m.url}#${p.ply}` : m.url)}" target="_blank" rel="noopener noreferrer">Open game on ${site} ↗</a>` : ''}`;
  }

  function renderLine() {
    $('t-line').innerHTML = nodes.map((n, i) => {
      if (!n.san) return '';
      const ply = p.ply - 2 + i;
      const label = i === 1 || ply % 2 === 0 ? numbered(ply, n.san) : n.san;
      return `<button class="mv${i === cur ? ' cur' : ''}" data-i="${i}">${escapeHtml(label)}</button>`;
    }).join(' ');
    for (const b of $('t-line').querySelectorAll('.mv')) b.onclick = () => goto(Number(b.dataset.i));
    $('t-back').disabled = cur === 0;
    $('t-forward').disabled = cur >= nodes.length - 1;
  }

  function renderPick() {
    const t = prefs.tc;
    for (const b of document.querySelectorAll('[data-t-pick]')) {
      const on = b.dataset.tPick === t.pick;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', String(on));
    }
    for (const el of document.querySelectorAll('[data-t-only]')) el.hidden = el.dataset.tOnly !== t.pick;
    $('t-last').value = t.last;
    $('t-from').value = t.from;
    $('t-to').value = t.to;
    $('t-from').max = t.to || '';
    $('t-to').min = t.from || '';
    const n = pickedList.length;
    const range = n ? ` <span class="muted">(${pickedList[n - 1].day} to ${pickedList[0].day})</span>` : '';
    let txt = t.pick === 'all' ? `All <b>${fmtInt(n)}</b> games${range}`
      : t.pick === 'last' ? `Your last <b>${fmtInt(n)}</b> games${range}`
      : n ? `<b>${fmtInt(n)}</b> games in these dates${range}` : 'No games in these dates';
    const left = toScan();
    if (left && n) txt += ` · ${left.length ? `<b>${fmtInt(left.length)}</b> not scanned yet` : 'all scanned'}`;
    $('t-pick-summary').innerHTML = txt;
  }

  function renderScan() {
    renderPick();
    const el = $('t-scan-status');
    const run = status?.scan;
    const running = run && run.status === 'running';
    $('t-scan').hidden = !server || server.outdated || running || !!status?.error || !server.engine?.ok;
    $('t-stop').hidden = !running;
    $('t-progress').hidden = !running;
    if (!server || !status) return;
    if (status.error) { el.textContent = ''; return; } // the message above says what's wrong
    const parts = [`${fmtInt(status.scanned)} games scanned`, `${fmtInt(status.puzzles)} puzzle${status.puzzles === 1 ? '' : 's'} found`];
    if (running) {
      const left = run.todo - run.done;
      const elapsed = (Date.now() - run.startedAt) / 1000;
      const eta = run.done >= run.workers ? (elapsed / run.done) * left : null;
      parts.push(run.paused
        ? 'paused while an Analysis or Blunders run uses Stockfish'
        : `${fmtInt(left)} to go${eta ? ` · about ${fmtEta(eta)} left` : ''}`);
      $('t-bar').style.width = `${run.todo ? (100 * run.done) / run.todo : 100}%`;
    } else if (newGames != null) {
      // The scan covers the chosen games only (all games: everything not scanned yet).
      const left = toScan();
      const k = picked ? (left ? left.length : 0) : newGames;
      if (k) {
        const per = 6.3 / Math.max(1, status.threads || 10); // seconds per game (measured: 0.63 s with 10 threads on an 8-core PC)
        $('t-scan').textContent = `Scan ${fmtInt(k)} game${k === 1 ? '' : 's'} (about ${fmtEta(k * per)})`;
        $('t-scan').disabled = false;
      } else {
        $('t-scan').textContent = !pickedList.length ? 'No games chosen' : picked ? 'These games are all scanned' : 'All games scanned';
        $('t-scan').disabled = true;
      }
    }
    if (run && run.errors) parts.push(`${fmtInt(run.errors)} game${run.errors === 1 ? '' : 's'} skipped after an error (last: ${run.error})`);
    if (run && run.status === 'stopped') parts.push('stopped (it continues where it left off)');
    if (run && run.status === 'error') parts.push(`stopped with an error: ${run.error}`);
    el.textContent = parts.join(' · ');
  }

  function fmtEta(sec) {
    if (sec < 90) return `${Math.max(1, Math.round(sec))} s`;
    if (sec < 5400) return `${Math.round(sec / 60)} min`;
    return `${(sec / 3600).toFixed(1)} h`;
  }

  // ---------- server ----------
  async function refresh() {
    const r = await api(`/api/tactics?from=${puzzles.length}`);
    const before = puzzles.length;
    if (r.error) {
      $('t-server').textContent = r.error;
      $('t-server').hidden = false;
      $('t-scan').hidden = true;
    }
    if (r.from === before) puzzles = puzzles.concat(r.list);
    status = r;
    const running = r.scan && r.scan.status === 'running';
    if (!running && newGames == null) {
      const r2 = await api('/api/tactics/new');
      newGames = r2.newGames;
      scannedKeys = new Set(r2.scanned || []);
    }
    if (!running) clearInterval(pollTimer);
    // First puzzles just arrived: show one.
    if (!p && puzzles.length && before === 0) next();
    else render();
  }

  async function connect() {
    if (location.protocol === 'file:') {
      $('t-server').innerHTML = 'Tactics need the local server, which runs Stockfish. Double-click <b>Open Analysis.cmd</b> (it starts the server and opens this page).';
      $('t-server').hidden = false;
      render();
      return;
    }
    try {
      const s = await api('/api/status');
      server = { outdated: s.apiVersion !== API_VERSION, engine: s.engine };
      if (server.outdated) {
        $('t-server').textContent = 'The local server is from an older version. Close its window, start Open Analysis.cmd again, then reload this page.';
        $('t-server').hidden = false;
        render();
        return;
      }
      if (!s.engine || !s.engine.ok) {
        $('t-server').textContent = 'Stockfish was not found. See the README for where to put it, then restart the server.';
        $('t-server').hidden = false;
      } else {
        $('t-server').hidden = true;
        $('t-engine').textContent = s.engine.name;
      }
      newGames = null;
      await refresh();
      if (status.scan && status.scan.status === 'running') startPolling();
    } catch (e) {
      $('t-server').textContent = `Can’t reach the local server (${e.message}). Is it still running?`;
      $('t-server').hidden = false;
    }
    if (cg) cg.redrawAll();
  }

  function startPolling() {
    clearInterval(pollTimer);
    pollTimer = setInterval(() => refresh().catch(() => clearInterval(pollTimer)), 2000);
  }

  // ---------- events ----------
  $('t-scan').onclick = async () => {
    try {
      const body = { action: 'start' };
      if (picked) body.keys = (toScan() || pickedList).map((g) => g.key);
      status = { ...status, ...(await api('/api/tactics/scan', body)) };
      newGames = null;
      startPolling();
      render();
    } catch (e) { alert(`Could not start the scan: ${e.message}`); }
  };
  $('t-stop').onclick = async () => {
    await api('/api/tactics/scan', { action: 'stop' }).catch(() => {});
    newGames = null;
    setTimeout(() => refresh().catch(() => {}), 500);
  };
  // Changing which games: the next scan covers them, and only their puzzles are shown.
  const pickChanged = () => {
    savePrefs();
    computePick();
    if (!p || !pool().includes(p)) next(); else render();
  };
  for (const b of document.querySelectorAll('[data-t-pick]')) b.onclick = () => { prefs.tc.pick = b.dataset.tPick; pickChanged(); };
  $('t-last').addEventListener('change', () => {
    const v = Math.round(Number($('t-last').value));
    if ($('t-last').value !== '' && Number.isFinite(v)) prefs.tc.last = Math.min(100000, Math.max(1, v));
    pickChanged();
  });
  const onDate = () => {
    prefs.tc.from = $('t-from').value;
    prefs.tc.to = $('t-to').value;
    if (prefs.tc.from && prefs.tc.to && prefs.tc.from > prefs.tc.to) [prefs.tc.from, prefs.tc.to] = [prefs.tc.to, prefs.tc.from];
    pickChanged();
  };
  $('t-from').addEventListener('change', onDate);
  $('t-to').addEventListener('change', onDate);
  $('t-date-clear').onclick = () => { prefs.tc.from = prefs.tc.to = ''; pickChanged(); };
  // Download the puzzles that match the filters: one FEN per line, each the position
  // you're to move in (after the opponent's move).
  $('t-fen').onclick = () => {
    const text = fenFile(pool());
    if (!text) return;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `tactics-${new Date().toISOString().slice(0, 10)}.fen`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  $('t-next').onclick = next;
  $('t-next2').onclick = next;
  $('t-hint').onclick = () => {
    if (mode !== 'puzzle') return;
    hinted = true;
    cg.setAutoShapes([{ orig: p.best.slice(0, 2), brush: 'green' }]);
  };
  $('t-show').onclick = () => {
    if (mode !== 'puzzle') return;
    revealed = true;
    stats.tried += wrong ? 0 : 1;
    cg.setAutoShapes([{ orig: p.best.slice(0, 2), dest: p.best.slice(2, 4), brush: 'green' }]);
    mode = 'busy';
    later(() => solve(), 700);
  };
  $('t-back').onclick = () => goto(cur - 1);
  $('t-forward').onclick = () => goto(cur + 1);
  $('t-reset').onclick = () => goto(1);
  $('t-flip').onclick = () => cg && cg.toggleOrientation();
  for (const b of document.querySelectorAll('#t-color button')) {
    b.onclick = () => { prefs.tc.color = b.dataset.c; savePrefs(); if (!p || !pool().includes(p)) next(); else render(); };
  }
  for (const b of document.querySelectorAll('#t-gap button')) {
    b.onclick = () => { prefs.tc.gap = Number(b.dataset.gap); savePrefs(); if (!p || !pool().includes(p)) next(); else render(); };
  }
  $('t-missed').onclick = () => { prefs.tc.missed = !prefs.tc.missed; savePrefs(); if (!p || !pool().includes(p)) next(); else render(); };
  document.addEventListener('keydown', (e) => {
    if (prefs.view !== 'tactics' || !p || e.target.closest?.('input, textarea, select')) return;
    if (promoDone) { if (e.key === 'Escape') promoDone(null); return; }
    if (e.key === 'n' || e.key === 'N') next();
    else if (mode !== 'solved') return;
    else if (e.key === 'ArrowLeft') goto(cur - 1);
    else if (e.key === 'ArrowRight') goto(cur + 1);
    else if (e.key === 'ArrowUp') goto(1);
    else if (e.key === 'f') cg.toggleOrientation();
    else return;
    e.preventDefault();
  });

  render();
  connect(); // main.js only calls reconnect when switching tabs
  return { reconnect: connect, refresh: render, next, show: (id) => { const x = puzzles.find((q) => q.id === id); if (x) load(x); }, get puzzle() { return p; }, get mode() { return mode; }, get cg() { return cg; } };
}
