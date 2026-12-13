// Checks the Tactics "Download FENs" export: tricky positions, bad puzzles, and every saved puzzle.
// Usage: node test/tactics-fen.test.mjs [path/to/tactics.json]   (defaults to data/tactics.json)
import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';
import { puzzleFen, fenFile } from '../src/tactics-fen.js';

const P = (fenBefore, oppMove, extra = {}) => ({ fenBefore, oppMove, ...extra });

// Nothing to export
assert.equal(fenFile([]), '');

// White moves, black to solve; the move numbers advance like in a real game
assert.equal(puzzleFen(P('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'g1f3')),
  'rnbqkbnr/pppppppp/8/8/8/5N2/PPPPPPPP/RNBQKB1R b KQkq - 1 1');
// Black moves, white to solve; full move number goes up
assert.equal(puzzleFen(P('rnbqkbnr/pppppppp/8/8/8/5N2/PPPPPPPP/RNBQKB1R b KQkq - 1 1', 'e7e5')),
  'rnbqkbnr/pppp1ppp/8/4p3/8/5N2/PPPPPPPP/RNBQKB1R w KQkq - 0 2');

// Opponent promotes: to a queen, and under-promotes to a knight
assert.equal(puzzleFen(P('4k3/P7/8/8/8/8/8/4K3 w - - 0 1', 'a7a8q')), 'Q3k3/8/8/8/8/8/8/4K3 b - - 0 1');
assert.equal(puzzleFen(P('4k3/P7/8/8/8/8/8/4K3 w - - 0 1', 'a7a8n')), 'N3k3/8/8/8/8/8/8/4K3 b - - 0 1');
// Promotion with capture, giving check
assert.equal(puzzleFen(P('1n2k3/P7/8/8/8/8/8/4K3 w - - 0 1', 'a7b8q')), '1Q2k3/8/8/8/8/8/8/4K3 b - - 0 1');

// Double pawn push next to an enemy pawn: the en-passant square is kept, so you can capture
const ep = puzzleFen(P('4k3/8/8/8/3p4/8/4P3/4K3 w - - 0 1', 'e2e4'));
assert.equal(ep, '4k3/8/8/8/3pP3/8/8/4K3 b - e3 0 1');
assert.ok(new Chess(ep).move('dxe3'), 'en passant must be playable from the exported FEN');

// Opponent castles: their rights go, yours stay
assert.equal(puzzleFen(P('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'e1g1')), 'r3k2r/8/8/8/8/8/8/R4RK1 b kq - 1 1');
// Opponent's rook move takes away only that side's castling
assert.equal(puzzleFen(P('r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1', 'h8h1')), 'r3k3/8/8/8/8/8/8/R3K2r w Qq - 0 2');

// Opponent gives check: still a legal position, you to move
const chk = puzzleFen(P('4k3/8/8/8/8/8/8/R3K3 w - - 0 1', 'a1a8'));
assert.equal(chk, 'R3k3/8/8/8/8/8/8/4K3 b - - 1 1');
assert.ok(new Chess(chk).inCheck());

// Bad puzzles: an illegal move falls back to the stored position; with no usable position it's skipped
const stored = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
assert.equal(puzzleFen(P('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'e2e5', { fen: stored })), stored);
assert.equal(puzzleFen(P('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'e2e5')), null);
assert.equal(puzzleFen(P('not a fen', 'e2e4')), null);
assert.equal(puzzleFen(P('not a fen', 'e2e4', { fen: 'also bad' })), null);
assert.equal(puzzleFen({}), null);
assert.equal(fenFile([P('not a fen', 'e2e4'), P('4k3/P7/8/8/8/8/8/4K3 w - - 0 1', 'a7a8q')]), 'Q3k3/8/8/8/8/8/8/4K3 b - - 0 1\n');
assert.equal(fenFile([P('not a fen', 'e2e4')]), '');
console.log('OK: tricky positions and bad puzzles');

// Every saved puzzle: one line each, legal, the solver to move, and the solution playable.
const file = process.argv[2] || new URL('../data/tactics.json', import.meta.url);
if (!existsSync(file)) {
  console.log('(no data/tactics.json: skipped the saved puzzles)');
} else {
  const { puzzles } = JSON.parse(readFileSync(file, 'utf8'));
  const text = fenFile(puzzles);
  assert.ok(text.endsWith('\n') && !text.includes('\r') && !text.includes('\n\n'));
  const lines = text.slice(0, -1).split('\n');
  assert.equal(lines.length, puzzles.length);
  const uci = (u) => ({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  const kinds = { promo: 0, ep: 0, check: 0, black: 0 };
  lines.forEach((f, i) => {
    const x = puzzles[i];
    const c = new Chess(f);
    assert.equal(c.turn(), x.meta.myColor[0], `side to move in ${x.id}`);
    // Same position the scan analysed (ignoring move numbers)
    assert.equal(f.split(' ').slice(0, 4).join(' '), x.fen.split(' ').slice(0, 4).join(' '), x.id);
    assert.ok(c.move(uci(x.best)), `best move legal in ${x.id}`);
    if (x.oppMove.length > 4) kinds.promo++;
    if (f.split(' ')[3] !== '-') kinds.ep++;
    if (new Chess(f).inCheck()) kinds.check++;
    if (c.turn() === 'w') kinds.black++; // after the best move, white is to move when black solved
  });
  console.log(`OK: ${puzzles.length} saved puzzles export (${kinds.promo} after a promotion, ${kinds.ep} with en passant, ${kinds.check} in check, ${kinds.black} as black)`);
}
