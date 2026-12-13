// FENs for the Tactics "Download FENs" button: each puzzle's position with you to move,
// i.e. after the opponent's move. No DOM here, so it can be tested in Node.
import { Chess } from 'chess.js';

const uciMove = (u) => ({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });

// The puzzle position, or null if the puzzle doesn't give a legal one.
export function puzzleFen(x) {
  try {
    const c = new Chess(x.fenBefore);
    c.move(uciMove(x.oppMove));
    return c.fen();
  } catch {
    // Fall back to the position the scan stored, if it's legal.
    try { return x.fen ? new Chess(x.fen).fen() : null; } catch { return null; }
  }
}

// The file's text: one FEN per line, ending with a newline ('' when there are none).
export function fenFile(puzzles) {
  const lines = [];
  for (const x of puzzles) {
    const f = puzzleFen(x);
    if (f) lines.push(f);
  }
  return lines.length ? lines.join('\n') + '\n' : '';
}
