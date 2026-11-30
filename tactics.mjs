// Tactics scan: goes through your games and finds positions where you had exactly one good
// move. It runs in the server, in the background, and saves what it finds to
// data/tactics.json (its own file: the games database is only read).
//
// The rule, for a position where it's your move in one of your games:
//   start  = the evaluation just before your opponent's last move, from your side
//   best   = the evaluation after your best move
//   second = the evaluation after your second-best move
//   It's a tactic when start <= +2.00, best - start > 3.00 and second - start <= 3.00
//   (only one move gains more than 3 pawns). Positions with a single legal move are skipped.
// Mates count as huge scores (see MATE).
//
// Two passes per game. A quick pass (few nodes) evaluates the positions and keeps loose
// candidates; each candidate is then checked again with a much deeper search, and only
// positions that pass the exact rule at that depth are saved.
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { cpus } from 'node:os';
import { Chess } from 'chess.js';
import { Engine } from './engine.mjs';
import { Board } from './src/explorer.js';

export const RULES = { maxStart: 200, minGain: 300 }; // centipawns
const QUICK = { nodes: 30000, maxStart: 260, minGain: 200, maxSecondGain: 450 }; // loose pre-filter
const DEEP_NODES = 1000000; // about a second per search on one thread
export const MATE = 100000;
const SAVE_EVERY = 10000;

// Engine line -> centipawns from `color`'s side. A mate in N is worth MATE - 10N.
export function lineScore(l, color) {
  if (!l) return null;
  let s;
  if (l.mate != null) s = l.mate > 0 ? MATE - l.mate * 10 : -MATE - l.mate * 10;
  else s = l.cp ?? 0;
  return color === 'white' ? s : -s;
}

// The rule itself (all scores in centipawns from your side).
export function isTactic({ start, best, second, legal }, r = RULES) {
  if (legal < 2 || start == null || best == null || second == null) return false;
  return start <= r.maxStart && best - start > r.minGain && second - start <= r.minGain;
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// Positions of a game: fens[k] is the position after k plies.
function positions(g) {
  const ucis = g.uci.split(' ');
  const b = new Board();
  const fens = [b.fen()];
  for (const u of ucis) { b.play(u); fens.push(b.fen()); }
  return { ucis, fens };
}

// Scans one game with one engine. Returns the puzzles found (possibly none).
export async function scanGame(engine, g, { quickNodes = QUICK.nodes, deepNodes = DEEP_NODES } = {}) {
  const color = g.myColor;
  const mine = color === 'white' ? 0 : 1; // my moves are at even plies (White) or odd plies (Black)
  const { ucis, fens } = positions(g);
  const out = [];
  // fens[k] has you to move when k is even (White) or odd (Black); k = 0 has no opponent move before it.
  for (let k = mine === 0 ? 2 : 1; k < fens.length; k += 2) {
    // Before the opponent's move (they are to move there).
    const pre = await engine.search(fens[k - 1], { nodes: quickNodes, multipv: 1, fresh: true });
    if (engine.aborted) return null;
    const start = lineScore(pre.lines[0], color);
    if (start == null || start > QUICK.maxStart) continue;
    const now = await engine.search(fens[k], { nodes: quickNodes, multipv: 2, fresh: true });
    if (engine.aborted) return null;
    if (now.lines.length < 2) continue; // game over or only one legal move
    const best = lineScore(now.lines[0], color);
    const second = lineScore(now.lines[1], color);
    if (best - start <= QUICK.minGain || second - start > QUICK.maxSecondGain) continue;

    // Candidate: check it properly with deep searches.
    const legal = new Chess(fens[k]).moves().length;
    const dNow = await engine.search(fens[k], { nodes: deepNodes, multipv: 2, fresh: true });
    if (engine.aborted) return null;
    if (dNow.lines.length < 2) continue;
    const s = { start, best: lineScore(dNow.lines[0], color), second: lineScore(dNow.lines[1], color), legal };
    // Clearly not a tactic even allowing for the quick start eval being off: skip the second deep search.
    if (s.best - start <= QUICK.minGain || s.second - start > QUICK.maxSecondGain) continue;
    const dPre = await engine.search(fens[k - 1], { nodes: deepNodes, multipv: 1, fresh: true });
    if (engine.aborted) return null;
    s.start = lineScore(dPre.lines[0], color);
    if (!isTactic(s)) continue;
    const [l1, l2] = dNow.lines;
    const played = ucis[k] || null;
    let playedScore = null;
    if (played === l1.move) playedScore = s.best;
    else if (played === l2.move) playedScore = s.second;
    else if (played) {
      const after = await engine.search(fens[k + 1], { nodes: quickNodes * 4, multipv: 1, fresh: true });
      if (engine.aborted) return null;
      playedScore = after.over === 'checkmate' ? MATE : lineScore(after.lines[0], color);
    }
    out.push({
      id: `${g.key}:${k}`, game: g.key, ply: k,
      fenBefore: fens[k - 1], oppMove: ucis[k - 1], fen: fens[k],
      best: l1.move, pv: l1.pv, depth: l1.depth,
      second: l2.move, secondPv: l2.pv,
      startScore: s.start, bestScore: s.best, secondScore: s.second,
      played, playedScore,
      meta: {
        url: g.url, date: g.date, source: g.source, myColor: g.myColor, opponent: g.opponent,
        myRating: g.myRating, oppRating: g.oppRating, timeClass: g.timeClass, result: g.result,
      },
    });
  }
  return out;
}

// The scan controller used by serve.mjs.
//   busy(): true while the main analysis job runs (the scan pauses so they don't fight for the CPU)
export function createTactics({ dataDir, enginePath, busy = () => false, workers: nWorkers }) {
  const threads = nWorkers || Math.max(1, cpus().length - 2);
  const file = join(dataDir, 'tactics.json');
  const gamesFile = join(dataDir, 'games.json');
  let db = { version: 1, rules: RULES, quickNodes: QUICK.nodes, deepNodes: DEEP_NODES, scanned: [], puzzles: [] };
  let loadError = null; // a damaged tactics.json disables tactics (and is never overwritten); other tabs keep working
  if (existsSync(file)) {
    try {
      db = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(db.puzzles) || !Array.isArray(db.scanned || [])) throw new Error('unexpected contents');
      db.scanned ||= [];
    } catch (e) {
      loadError = `${file} can't be read (${e.message}). Move it away to start over.`;
      db = { ...db, scanned: [], puzzles: [] };
    }
  }
  const scanned = new Set(db.scanned);
  let scan = null;
  let engines = [];
  let saveTimer = null;

  function save() {
    if (loadError) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    db.scanned = [...scanned];
    db.updatedAt = new Date().toISOString();
    mkdirSync(dataDir, { recursive: true });
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(db));
    renameSync(tmp, file);
  }
  const saveSoon = () => { if (!saveTimer) saveTimer = setTimeout(save, SAVE_EVERY); };

  // Games still to scan, newest first (so recent games give puzzles soonest).
  let cache = { mtime: 0, all: [] };
  function pending() {
    if (!existsSync(gamesFile)) return { todo: [], total: 0 };
    const mtime = statSync(gamesFile).mtimeMs;
    if (mtime !== cache.mtime) {
      const all = JSON.parse(readFileSync(gamesFile, 'utf8')).games
        .filter((g) => (g.variant || 'standard') === 'standard' && g.uci && g.key)
        .map((g) => ({ // keep only what the scan needs, not the PGNs
          key: g.key, uci: g.uci, date: g.date, url: g.url, source: g.source, myColor: g.myColor,
          opponent: g.opponent, myRating: g.myRating, oppRating: g.oppRating, timeClass: g.timeClass, result: g.result,
        }));
      cache = { mtime, all };
    }
    const { all } = cache;
    const todo = all.filter((g) => !scanned.has(g.key)).sort((a, b) => (a.date < b.date ? 1 : -1));
    return { todo, total: all.length };
  }

  function view() {
    const s = scan && {
      status: scan.status, done: scan.done, todo: scan.todo, found: scan.found, startedAt: scan.startedAt,
      finishedAt: scan.finishedAt, paused: scan.paused, workers: scan.workers, error: scan.error,
      errors: scan.errors || 0,
    };
    return {
      scan: s, scanned: scanned.size, puzzles: db.puzzles.length, rules: db.rules || RULES,
      engine: !!enginePath, error: loadError, threads,
    };
  }

  async function worker(e, queue, run) {
    while (run.status === 'running') {
      if (busy()) { run.paused = true; await sleep(1000); continue; }
      run.paused = false;
      const g = queue.shift();
      if (!g) return;
      let found;
      try {
        found = await scanGame(e, g);
      } catch (err) {
        run.errors = (run.errors || 0) + 1;
        run.error = `${g.key}: ${err.message}`;
        run.done++;
        if (!e.proc) return; // this engine died; the other workers carry on
        continue; // skip this game this time; it stays unscanned
      }
      if (!found) return; // stopped mid-game: the game stays unscanned
      db.puzzles.push(...found);
      run.found += found.length;
      scanned.add(g.key);
      run.done++;
      saveSoon();
    }
  }

  // keys: optional list of game keys to limit the scan to (the page's "Last games" / "Date
  // range" choice); without it every game not scanned yet is scanned.
  async function start(keys) {
    if (!enginePath) throw new Error('Stockfish not found');
    if (loadError) throw new Error(loadError);
    if (scan && scan.status === 'running') return view();
    let { todo } = pending();
    if (keys) { const want = new Set(keys); todo = todo.filter((g) => want.has(g.key)); }
    const n = Math.max(1, Math.min(todo.length || 1, threads));
    scan = { status: 'running', done: 0, todo: todo.length, found: 0, startedAt: Date.now(), finishedAt: null, workers: n };
    const run = scan;
    if (!todo.length) { run.status = 'done'; run.finishedAt = Date.now(); return view(); }
    const mine = Array.from({ length: n }, () => new Engine(enginePath, { threads: 1, hash: 16 }));
    engines = mine;
    (async () => {
      try {
        await Promise.all(mine.map((e) => worker(e, todo, run)));
        if (run.status === 'running') run.status = 'done';
      } catch (err) {
        run.status = 'error';
        run.error = err.message;
      }
      for (const e of mine) e.quit();
      if (engines === mine) engines = [];
      run.finishedAt = Date.now();
      save();
    })();
    return view();
  }

  function stop() {
    if (scan && scan.status === 'running') {
      scan.status = 'stopped';
      for (const e of engines) { e.aborted = true; e.stop(); }
    }
    return view();
  }

  return {
    view,
    start,
    stop,
    puzzles: (from = 0) => db.puzzles.slice(from),
    newGames: () => pending().todo.length,
    scannedKeys: () => [...scanned],
    flush: () => { if (saveTimer) save(); },
  };
}
