// Checks the blunder finder: positions against chess.js, and the drop rule on made-up evals.
// Usage: node test/blunders.test.mjs [path/to/games.js]   (defaults to data/games.js)
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';
import { selectGames, collectMoves, findBlunders, scoreFor, posKey } from '../src/blunders-core.js';

const file = process.argv[2] || new URL('../data/games.js', import.meta.url);
const src = readFileSync(file, 'utf8');
const data = JSON.parse(src.slice(src.indexOf('=') + 1).trim().replace(/;$/, ''));
const games = data.games.map((r) => ({ ...Object.fromEntries(data.fields.map((f, i) => [f, r[i]])), day: '' }));
games.forEach((g) => { g.day = g.date.slice(0, 10); });
const newestFirst = games.map((_, i) => i).sort((a, b) => (games[a].date < games[b].date ? 1 : -1));
const all = { color: 'both', source: 'all', time: ['bullet', 'blitz', 'rapid', 'classical', 'daily'], mode: 'last', last: 300 };

// 1. Positions before/after each of my moves match chess.js (ignoring the en-passant field,
//    which chess.js only writes when a capture is possible).
const noEp = (fen) => posKey(fen).split(' ').slice(0, 3).join(' ');
const sel = selectGames(games, all, newestFirst);
assert.equal(sel.length, Math.min(300, games.length));
const col = collectMoves(games, sel);
let checked = 0;
const byGame = new Map();
for (const m of col.moves) { if (!byGame.has(m.gi)) byGame.set(m.gi, []); byGame.get(m.gi).push(m); }
for (const [gi, ms] of byGame) {
  const g = games[gi];
  const c = new Chess();
  const fens = [c.fen()];
  for (const san of g.moves.split(' ')) { c.move(san); fens.push(c.fen()); }
  const mine = g.myColor === 'white' ? 0 : 1;
  assert.equal(ms.length, Math.ceil((fens.length - 1 - mine) / 2), `move count in game ${gi}`);
  for (const m of ms) {
    assert.equal(m.ply % 2, mine);
    assert.equal(noEp(col.fens[m.before]), noEp(fens[m.ply]), `before, game ${gi} ply ${m.ply}`);
    assert.equal(noEp(col.fens[m.after]), noEp(fens[m.ply + 1]), `after, game ${gi} ply ${m.ply}`);
    checked++;
  }
}
console.log(`${checked} moves in ${byGame.size} games match chess.js; ${col.fens.length} different positions`);

// 2. Filters.
for (const color of ['white', 'black']) {
  for (const gi of selectGames(games, { ...all, color }, newestFirst)) assert.equal(games[gi].myColor, color);
}
for (const gi of selectGames(games, { ...all, time: ['blitz'] }, newestFirst)) assert.equal(games[gi].timeClass, 'blitz');
const lastFive = selectGames(games, { ...all, last: 5 }, newestFirst);
assert.deepEqual(lastFive, newestFirst.slice(0, 5));

// 3. The drop rule, on a tiny fake game: White plays e4, then a move that hangs mate.
const fake = [{ myColor: 'white', uci: 'e2e4 e7e5 d1h5 b8c6 f1c4 g8f6', moves: 'e4 e5 Qh5 Nc6 Bc4 Nf6' }];
const fc = collectMoves(fake, [0]);
const fakeEvals = (scores) => Object.fromEntries(fc.fens.map((f, i) => [f, scores[i]]));
// positions: 0 start, 1 after e4, 2 after e5, 3 after Qh5, 4 after Nc6, 5 after Bc4, 6 after Nf6
const ev = fakeEvals([{ cp: 30 }, { cp: 30 }, { cp: 40 }, { cp: -270 }, { cp: 20 }, { cp: -290 }, { mate: 1 }]);
let r = findBlunders(fake, fc, ev, { threshold: 3, cap: 10 });
// Qh5: +0.40 -> −2.70 is 3.1 lost: a blunder. Bc4: +0.20 -> −2.90 is exactly... 3.1 too.
assert.deepEqual(r.blunders.map((b) => b.ply), [2, 4]);
r = findBlunders(fake, fc, ev, { threshold: 3.2, cap: 10 });
assert.deepEqual(r.blunders.map((b) => b.ply), []);
// Exactly 3.00 lost is not "more than 3".
r = findBlunders(fake, fc, fakeEvals([{ cp: 0 }, { cp: 0 }, { cp: 100 }, { cp: -200 }, {}, {}, {}]), { threshold: 3 });
assert.equal(r.blunders.length, 0);
// Missing evals are counted, not guessed.
r = findBlunders(fake, fc, { [fc.fens[0]]: { cp: 0 } }, {});
assert.equal(r.missing, 3);
assert.equal(r.checked, 0);
// From Black's side the sign flips.
assert.equal(scoreFor({ cp: 150 }, 'black'), -150);
assert.ok(scoreFor({ mate: -2 }, 'black') > scoreFor({ mate: -5 }, 'black'));
// The cap: +15 -> +11 is not a blunder with it, and is without it.
const winning = fakeEvals([{ cp: 1500 }, { cp: 1100 }, {}, {}, {}, {}, {}]);
assert.equal(findBlunders(fake, fc, winning, { threshold: 3, cap: 10 }).blunders.length, 0);
assert.equal(findBlunders(fake, fc, winning, { threshold: 3, cap: 0 }).blunders.length, 1);
// Missing a mate but staying +8 doesn't count with the cap; walking into mate does.
assert.equal(findBlunders(fake, fc, fakeEvals([{ mate: 3 }, { cp: 800 }, {}, {}, {}, {}, {}]), { cap: 10 }).blunders.length, 0);
assert.equal(findBlunders(fake, fc, fakeEvals([{ cp: 100 }, { mate: -2 }, {}, {}, {}, {}, {}]), { cap: 10 }).blunders.length, 1);
// Skipping the opening: only moves from your move skip+1 on, and only their positions.
for (const skip of [1, 5]) {
  const sc = collectMoves(games, sel, skip);
  const expect = col.moves.filter((m) => Math.floor(m.ply / 2) >= skip);
  assert.equal(sc.moves.length, expect.length, `skip ${skip}: move count`);
  sc.moves.forEach((m, i) => {
    assert.equal(m.ply, expect[i].ply);
    assert.equal(sc.fens[m.before], col.fens[expect[i].before]);
    assert.equal(sc.fens[m.after], col.fens[expect[i].after]);
  });
  const used = new Set(sc.moves.flatMap((m) => [m.before, m.after]));
  assert.equal(used.size, sc.fens.length, `skip ${skip}: no unused positions`);
  console.log(`skip ${skip}: ${sc.moves.length} moves, ${sc.fens.length} positions`);
}
assert.deepEqual(collectMoves(fake, [0], 1).moves.map((m) => m.ply), [2, 4]);
console.log('Blunder rule checks passed');
