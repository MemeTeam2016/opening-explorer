// Blunder finding without any page code, so the tests can use it too.
//
// Every position of each chosen game is evaluated by Stockfish. For each of your moves the
// evaluation before it (the position you were looking at) is compared with the evaluation
// after it, both from your side. A move that loses more than the threshold is a blunder.
import { Board } from './explorer.js';

export const posKey = (fen) => fen.split(' ').slice(0, 4).join(' ');
export const MATE = 100000;

// White-POV engine entry -> centipawns from `color`'s side (higher is better for that side).
// A mate in N is worth MATE - 10N, so a faster mate scores higher and getting mated lower.
export function scoreFor(e, color) {
  let s;
  if (e.mate != null) s = e.mate > 0 ? MATE - e.mate * 10 : -MATE - e.mate * 10;
  else s = e.cp ?? 0;
  return color === 'white' ? s : -s;
}

// Games matching the filters, as indices into `games`.
//   opts: { color: 'white'|'black'|'both', source, time: [timeClass], mode: 'dates'|'last', from, to, last }
// `newestFirst` is the list of all game indices sorted from newest to oldest.
export function selectGames(games, opts, newestFirst) {
  const times = new Set(opts.time);
  const byLast = opts.mode === 'last';
  const order = byLast ? newestFirst : games.map((_, i) => i);
  const out = [];
  for (const gi of order) {
    if (byLast && out.length >= opts.last) break;
    const g = games[gi];
    if (!g.uci) continue;
    if (opts.color !== 'both' && g.myColor !== opts.color) continue;
    if (!times.has(g.timeClass)) continue;
    if (opts.source !== 'all' && g.source !== opts.source) continue;
    if (!byLast && ((opts.from && g.day < opts.from) || (opts.to && g.day > opts.to))) continue;
    out.push(gi);
  }
  return out;
}

// Replays the games and lists every move you made, with the positions before and after it.
// Positions are stored once in `fens`; moves point into it, so repeats cost nothing extra.
// `skip` leaves out your first `skip` moves (the opening); their positions aren't listed.
//   returns { fens: [fen], moves: [{ gi, ply, before, after }] }   (ply is 0-based: 0 = White's first move)
export function collectMoves(games, indices, skip = 0) {
  const fens = [];
  const at = new Map(); // position key -> index into fens
  const id = (fen) => {
    const k = posKey(fen);
    let i = at.get(k);
    if (i === undefined) { i = fens.length; fens.push(fen); at.set(k, i); }
    return i;
  };
  const moves = [];
  for (const gi of indices) {
    const g = games[gi];
    const ucis = g.uci.split(' ');
    const mine = g.myColor === 'white' ? 0 : 1;
    const first = 2 * skip; // your move number skip+1 is ply 2*skip (White) or 2*skip+1 (Black)
    const b = new Board();
    let prev = b.fen();
    for (let ply = 0; ply < ucis.length; ply++) {
      b.play(ucis[ply]);
      const cur = b.fen();
      if (ply % 2 === mine && ply >= first) moves.push({ gi, ply, before: id(prev), after: id(cur) });
      prev = cur;
    }
  }
  return { fens, moves };
}

// Score used to compare: optionally clamped to ±cap pawns, so "missed a faster mate" or
// "+15 became +11" don't count when you are winning either way.
function capped(s, cap) {
  if (!cap) return s;
  const c = cap * 100;
  return Math.max(-c, Math.min(c, s));
}

// The blunders among `moves`, given evals by FEN (White POV). Moves whose two positions are
// not both evaluated yet are skipped and counted in `missing`. Each blunder is the move
// (`before`/`after` index into fens) plus its two evals and scores from your side.
//   opts: { threshold (pawns, a move must lose MORE than this), cap (pawns, 0 = no cap) }
export function findBlunders(games, { fens, moves }, evals, { threshold = 3, cap = 10 } = {}) {
  const out = [];
  let checked = 0, missing = 0;
  for (const m of moves) {
    const eb = evals[fens[m.before]];
    const ea = evals[fens[m.after]];
    if (!eb || !ea) { missing++; continue; }
    checked++;
    const color = games[m.gi].myColor;
    const scoreBefore = scoreFor(eb, color);
    const scoreAfter = scoreFor(ea, color);
    const drop = capped(scoreBefore, cap) - capped(scoreAfter, cap);
    if (drop > threshold * 100) out.push({ ...m, eb, ea, scoreBefore, scoreAfter, drop });
  }
  return { blunders: out, checked, missing };
}
