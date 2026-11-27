// Tests the tactics rule, and (if Stockfish is found) the scan on two small games.
//   node test/tactics.test.mjs
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { isTactic, lineScore, scanGame, MATE } from '../tactics.mjs';
import { Engine, findStockfish } from '../engine.mjs';

// ---- the rule (centipawns from your side) ----
const t = (start, best, second, legal = 20) => isTactic({ start, best, second, legal });
assert.equal(t(0, 301, 0), true, 'gains just over 3 pawns');
assert.equal(t(0, 300, 0), false, 'exactly 3 pawns is not more than 3');
assert.equal(t(200, 520, 100), true, 'start of exactly +2.00 is allowed');
assert.equal(t(201, 900, 100), false, 'start above +2.00');
assert.equal(t(-500, -150, -480), true, 'from a losing position too');
assert.equal(t(0, 900, 301), false, 'a second move also gains more than 3');
assert.equal(t(0, 900, 300), true, 'second move gaining exactly 3 is fine');
assert.equal(t(0, MATE - 30, 50), true, 'a mate counts as a huge gain');
assert.equal(t(0, 900, 0, 1), false, 'only one legal move is not a puzzle');

// ---- engine scores ----
assert.equal(lineScore({ cp: 120 }, 'white'), 120);
assert.equal(lineScore({ cp: 120 }, 'black'), -120);
assert.equal(lineScore({ mate: 2 }, 'white'), MATE - 20);
assert.equal(lineScore({ mate: -3 }, 'white'), -MATE + 30);
assert.equal(lineScore({ mate: -3 }, 'black'), MATE - 30);
console.log('OK: rule and scores');

// ---- the scan, with a real engine ----
const root = fileURLToPath(new URL('..', import.meta.url));
const path = findStockfish(null, root);
if (!path) {
  console.log('Stockfish not found: skipping the scan test');
} else {
  const e = new Engine(path, { threads: 1, hash: 16 });
  // 2...Qg5?? hangs the queen: 3.Nxg5 is the only move that wins it.
  const asWhite = await scanGame(e, { key: 't:1', myColor: 'white', uci: 'e2e4 e7e5 g1f3 d8g5 f3g5' });
  assert.equal(asWhite.length, 1);
  assert.equal(asWhite[0].best, 'f3g5');
  assert.equal(asWhite[0].ply, 4);
  assert.equal(asWhite[0].oppMove, 'd8g5');
  assert.equal(asWhite[0].played, 'f3g5');
  // Same moves from Black's side: Black never gets such a chance.
  const asBlack = await scanGame(e, { key: 't:2', myColor: 'black', uci: 'e2e4 e7e5 g1f3 d8g5 f3g5' });
  assert.equal(asBlack.length, 0);
  // A quiet opening has no tactics.
  const quiet = await scanGame(e, { key: 't:3', myColor: 'white', uci: 'd2d4 d7d5 c2c4 e7e6 b1c3 g8f6 c1g5 f8e7' });
  assert.equal(quiet.length, 0);
  e.quit();
  console.log('OK: scan finds the hanging queen and nothing in a quiet opening');
}
