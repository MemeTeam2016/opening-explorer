// Minimal UCI wrapper around a native Stockfish binary.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { cpus, homedir, totalmem } from 'node:os';
import { Chess } from 'chess.js';

// Finds Stockfish: config path first, then ./engine, then ~/Downloads (as unzipped from
// the official stockfishchess.org download).
export function findStockfish(configured, root) {
  if (configured && existsSync(configured)) return configured;
  const isEngine = (f) => /^stockfish.*\.exe$/i.test(f) || /^stockfish[^.]*$/i.test(f);
  const search = (dir, depth) => {
    if (depth < 0 || !existsSync(dir)) return null;
    let entries;
    try { entries = readdirSync(dir); } catch { return null; }
    for (const f of entries) {
      const p = join(dir, f);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isFile() && isEngine(f)) return p;
    }
    for (const f of entries) {
      if (!/stockfish|engine/i.test(f)) continue;
      const p = join(dir, f);
      try { if (statSync(p).isDirectory()) { const r = search(p, depth - 1); if (r) return r; } } catch { /* skip */ }
    }
    return null;
  };
  return search(join(root, 'engine'), 3) || search(join(homedir(), 'Downloads'), 3);
}

// Hash (transposition table) size for a given search time. Measured on a Ryzen 7 5800X3D
// with 14 threads: a 10 s search fills about 40% of 512 MB, i.e. ~20 MB per second. This
// aims for ~50 MB per second (so the table stays under about half full), rounded up to a
// power of two, between 512 MB and 8 GB and never more than a quarter of the computer's RAM.
export function hashForMovetime(ms) {
  const want = (ms / 1000) * 50;
  let mb = 512;
  while (mb < want) mb *= 2;
  const cap = Math.min(8192, Math.floor(totalmem() / 1024 / 1024 / 4));
  return Math.max(16, Math.min(mb, cap));
}

export class Engine {
  // opts.threads: CPU threads (default: all but two). Small helper engines use 1.
  constructor(path, opts = {}) {
    this.path = path;
    this.opts = opts;
    this.multipv = 1;
    this.name = null;
    this.proc = null;
    this.buf = '';
    this.listeners = [];
    this.hash = null;
  }

  async start() {
    if (this.proc) return;
    this.proc = spawn(this.path, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        for (const l of this.listeners.slice()) l(line);
      }
    });
    this.proc.on('exit', () => { this.proc = null; });
    this.send('uci');
    await this.waitFor((l) => {
      const m = l.match(/^id name (.+)/);
      if (m) this.name = m[1];
      return l === 'uciok';
    });
    // Leave a couple of cores free so the computer stays responsive.
    const threads = this.opts.threads || Math.max(1, cpus().length - 2);
    this.threads = threads;
    this.send(`setoption name Threads value ${threads}`);
    this.send('isready');
    await this.waitFor((l) => l === 'readyok');
  }

  // Resizes the hash table (only between searches). Allocating a few GB takes a moment.
  async setHash(mb) {
    await this.start();
    if (this.hash === mb) return;
    this.send(`setoption name Hash value ${mb}`);
    this.send('isready');
    await this.waitFor((l) => l === 'readyok');
    this.hash = mb;
  }

  send(cmd) { this.proc.stdin.write(cmd + '\n'); }

  waitFor(pred) {
    return new Promise((resolve) => {
      const fn = (line) => {
        if (pred(line)) { this.listeners.splice(this.listeners.indexOf(fn), 1); resolve(line); }
      };
      this.listeners.push(fn);
    });
  }

  // Analyzes one position. Score is from White's point of view.
  async analyze(fen, movetime) {
    // Game already over: no search needed.
    const c = new Chess(fen);
    if (c.isCheckmate()) return { best: null, depth: 0, cp: c.turn() === 'w' ? -100000 : 100000, mate: null, pv: [], over: 'checkmate' };
    if (c.isStalemate()) return { best: null, depth: 0, cp: 0, mate: null, pv: [], over: 'stalemate' };
    await this.start();
    if (!this.hash) await this.setHash(hashForMovetime(movetime));
    let last = null;
    const onInfo = (l) => {
      if (l.startsWith('info ') && l.includes(' score ') && l.includes(' pv ') && !l.includes(' multipv 2')) last = l;
    };
    this.listeners.push(onInfo);
    this.send(`position fen ${fen}`);
    this.send(`go movetime ${movetime}`);
    const done = await this.waitFor((l) => l.startsWith('bestmove'));
    this.listeners.splice(this.listeners.indexOf(onInfo), 1);
    const best = done.split(' ')[1];
    const whiteToMove = fen.split(' ')[1] === 'w';
    const sign = whiteToMove ? 1 : -1;
    const out = { best: best && best !== '(none)' ? best : null, depth: null, cp: null, mate: null, pv: [] };
    if (last) {
      const depth = last.match(/ depth (\d+)/);
      const cp = last.match(/ score cp (-?\d+)/);
      const mate = last.match(/ score mate (-?\d+)/);
      const pv = last.match(/ pv (.+)$/);
      out.depth = depth ? Number(depth[1]) : null;
      if (cp) out.cp = sign * Number(cp[1]);
      if (mate) out.mate = sign * Number(mate[1]);
      if (pv) out.pv = pv[1].split(' ').slice(0, 8);
    }
    return out;
  }

  // Searches one position and returns up to `multipv` lines, best first, each with the move,
  // score (White's point of view) and principal variation. Limit by `nodes` or by `movetime`
  // in ms. `fresh` clears the hash first, so a node-limited search always gives the same
  // result (the tactics scan uses this).
  //   -> { lines: [{ move, cp, mate, pv: [uci], depth }], over?: 'checkmate'|'stalemate' }
  async search(fen, { nodes, movetime, multipv = 1, fresh = false } = {}) {
    const c = new Chess(fen);
    if (c.isCheckmate()) return { lines: [], over: 'checkmate' };
    if (c.isStalemate()) return { lines: [], over: 'stalemate' };
    await this.start();
    if (!this.hash) await this.setHash(this.opts.hash || hashForMovetime(movetime || 1000));
    if (this.multipv !== multipv) {
      this.send(`setoption name MultiPV value ${multipv}`);
      this.multipv = multipv;
    }
    if (fresh) {
      this.send('ucinewgame');
      this.send('isready');
      await this.waitFor((l) => l === 'readyok');
    }
    const sign = fen.split(' ')[1] === 'w' ? 1 : -1;
    const lines = [];
    const onInfo = (l) => {
      if (!l.startsWith('info ') || !l.includes(' pv ') || !l.includes(' score ')) return;
      if (l.includes(' lowerbound') || l.includes(' upperbound')) return;
      const k = Number((l.match(/ multipv (\d+)/) || [0, 1])[1]) - 1;
      const cp = l.match(/ score cp (-?\d+)/);
      const mate = l.match(/ score mate (-?\d+)/);
      const pv = l.match(/ pv (.+)$/)[1].split(' ');
      lines[k] = {
        move: pv[0], cp: cp ? sign * Number(cp[1]) : null, mate: mate ? sign * Number(mate[1]) : null,
        pv: pv.slice(0, 12), depth: Number((l.match(/ depth (\d+)/) || [0, 0])[1]),
      };
    };
    this.listeners.push(onInfo);
    this.send(`position fen ${fen}`);
    this.send(nodes ? `go nodes ${nodes}` : `go movetime ${movetime || 1000}`);
    await this.waitFor((l) => l.startsWith('bestmove'));
    this.listeners.splice(this.listeners.indexOf(onInfo), 1);
    return { lines: lines.filter(Boolean) };
  }

  stop() { if (this.proc) this.send('stop'); }

  quit() { if (this.proc) { this.send('quit'); this.proc = null; } }
}
