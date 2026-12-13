# Opening Explorer

A local tool for exploring the openings in **your own games**. It downloads all your games
from chess.com and Lichess into one local database. A Lichess-style explorer then shows, for
any position, which moves were played in your games, how often, and how they turned out for
you (won / drawn / lost). An **Analysis** view runs Stockfish on your games and ranks the
positions you reached from worst to best for you, and a **Blunders** view runs it on every
move of your games and lists the moves where you threw away more than 3 pawns. A
**Tactics** view finds positions in your games where only one move wins big, and lets you
solve them as puzzles.

Everything runs on your computer, with no CDN. The explorer needs no server. Analysis uses a
small local server, because a web page can't start Stockfish on its own. The downloader talks
only to the public chess.com and Lichess APIs.

## Quick start (Windows)

1. **Install Node.js.** Get the LTS version from [nodejs.org](https://nodejs.org) and install
   it with the default options.
2. **Get this project.** On this GitHub page click **Code → Download ZIP**, then unzip it
   somewhere, for example your Documents folder. (Or `git clone` it.)
3. **Get Stockfish** (needed for the Analysis, Blunders and Tactics tabs). Download the
   Windows build from [stockfishchess.org/download](https://stockfishchess.org/download/)
   (Stockfish 19 or newer ships one "universal" build that picks the fastest code for your CPU)
   and unzip it in your **Downloads** folder, or in a folder named `engine` inside this project.
   It's found automatically in either place.
4. **Double-click `Open Analysis.cmd`.** The first time, it installs what it needs (about a
   minute). Then it opens the app in your browser. Keep the black window open while you use it;
   closing it stops the app.
5. **Enter your usernames** on the **Download** tab (chess.com and/or Lichess), click **Save
   usernames**, then **Download latest games**. The first download takes a few minutes. Click
   **Reload** when it's done.

That's it. Use the **Explorer** tab to browse your openings and **Analysis** to find the
positions where you go wrong. Next time, just double-click `Open Analysis.cmd` again and click
**Download latest games** to add your newest games.

Your games and settings stay on your computer (in `data/` and `config.json`). Nothing is sent
anywhere except requests to chess.com and Lichess for your public games.

**Mac or Linux:** install Node.js, then in a terminal in this folder run `npm install` and
`npm run serve`, and open http://localhost:5175. Set the `stockfish` path in `config.json` (see
below) to your Stockfish program.

## Setup by hand

Needs [Node.js](https://nodejs.org) 16 or newer.

```bash
npm install
```

Copy `config.example.json` to `config.json` and put in your usernames. Each site takes a
list, so several accounts work too:

```json
{
  "chesscom": ["your-chess.com-name"],
  "lichess": ["your-lichess-name"],
  "stockfish": "C:/path/to/stockfish-windows-x86-64-universal.exe"
}
```

`stockfish` is only needed for analysis. Get the official build from
[stockfishchess.org/download](https://stockfishchess.org/download/). If you leave `stockfish`
out, the server looks for a `stockfish*.exe` inside an `engine/` folder here, then inside
a `stockfish…` folder in your Downloads.

## 1. Download your games

```bash
npm run download
```

Or double-click **`Download Games.cmd`**. You can also skip `config.json` and pass names
directly: `node download.mjs --chesscom NAME --lichess NAME`.

**From the page:** with the local server running (`Open Analysis.cmd`, see below), the
**Download** tab lets you edit your usernames (saved to `config.json`; other settings in that
file are kept) and click **Download latest games**. The downloader's output appears in the
page as it runs, and when new games were added a **Reload** button brings them in. Before you
have any games, the page opens straight to this section.

- The first run downloads everything. That can take a few minutes, because Lichess streams
  about 20–30 games per second.
- **Re-running only adds new games.** Games are keyed by site and game id, so nothing is
  ever duplicated. Existing games are never changed or deleted.
- Before each save, the previous database is copied to `data/backups/` (the last 5 are kept; runs that add nothing make no backup).
  If `data/games.json` can't be read, the downloader stops rather than overwriting it.
- Rate limits: requests are sent one at a time. On HTTP 429 the downloader waits a full minute
  before retrying, as both sites ask. chess.com months that are already complete are skipped
  on later runs. Lichess resumes from your newest stored game.
- Requests carry a generic `User-Agent` with no personal details.

### The database

`data/games.json` holds one record per game:

| Field | Meaning |
|---|---|
| `key` | `chesscom:<id>` or `lichess:<id>` (unique) |
| `source`, `id`, `url`, `account` | Site, game id, link, and which of your accounts played it |
| `date` | ISO date (chess.com: end time, Lichess: start time) |
| `timeControl` | `600+5` (seconds + increment), or `1/86400` for daily/correspondence |
| `timeClass` | `bullet`, `blitz`, `rapid`, `classical` or `daily` |
| `rated`, `variant` | Rated flag; `standard` for normal chess (other variants are kept but not explored) |
| `myColor`, `opponent`, `myRating`, `oppRating` | From your point of view |
| `result`, `termination` | `win` / `draw` / `loss` for you, and how the game ended |
| `eco`, `opening` | Opening code and name as reported by the site |
| `moves`, `uci` | The moves in SAN (`e4 e5 Nf3`) and UCI (`e2e4 e7e5 g1f3`) |
| `pgn` | The original PGN |

The downloader also writes `data/games.js`, a compact copy for the explorer page. A page
opened from disk can't `fetch()` a JSON file, but it can load a script.

## 2. Explore

```bash
npm run build
```

Then open **`index.html`**, or double-click **`Open Explorer.cmd`**. A built copy is already
included, so you only need to rebuild after changing `src/`. Reload the page after each
download to see new games.

- The board starts at the initial position. The table lists every move played from the
  current position in your games, with its share, game count, and a won/drawn/lost bar
  (Σ is the total). **Click a move** to play it, or make any move on the board.
- **Back / Forward / Start / Reset** controls, also on the keys ← → ↑. `F` flips the board.
  Click a move in the move list above the table to jump back to it.
- Filters: **my color** (White / Black / Both), **site**, **time control**, and a **date range**
  (From / To, both inclusive, in your local time zone; leave either empty for no limit, ×
  clears both). They are remembered in your browser.
- Positions are matched by position, not move order, so transpositions merge (like the Lichess
  explorer). Each game counts once per position. The first 25 moves of each game are indexed.
- *Recent games* links to the latest games that reached the current position.

## 3. Analyze with Stockfish

Double-click **`Open Analysis.cmd`**, or run `npm run serve` and open http://localhost:5175.
(The same server also powers the Download tab.)
Keep that window open while you use the page; closing it stops the server. Then click
**Analysis** at the top.

1. Pick which games with the tabs at the top: **Date range** (all games between two dates;
   leave a date empty for no limit) or **Last games** (your most recent *N* games that match
   the other options and reach the chosen move, newest first).
   Then choose **I play** (White / Black), **After my move** (a move number), **Seconds per
   position** (how long Stockfish thinks on each one; default 10, from 0.1 to 600), the
   **time controls**, and the **site**.
2. The page shows how many games reach that move and how many *different* positions that is.
   Repeated positions are analyzed only once and shown with a count (×N).
3. It shows an **estimated time** of *number of games × seconds per position* (games whose
   position is already analyzed are not counted). Click **Analyze with Stockfish…**, then confirm with the
   **Start · about …** button, which shows the same estimate.
4. Stockfish thinks for the chosen time on each position, using all but two CPU threads. Its
   memory (hash) grows with the time, about 50 MB per second rounded up to a power of two:
   512 MB up to 10 s, 1 GB to 20 s, 2 GB to 40 s, 4 GB to 80 s, and 8 GB beyond that (never
   more than a quarter of your RAM). On a 10 s search 512 MB is only about 40% used, so more
   memory only helps on longer searches. Results
   appear while it runs, **sorted from your worst evaluation to your best**. **Stop** ends
   early and keeps every finished position.

Each row shows the evaluation from your side (e.g. `−1.20`, or `#−3` for a mate against
you), the number of games, the line played, and the opening name.
The name is that of the deepest named position the line passed through, from the Lichess
opening list (matched by position, so transpositions get the right name). Click a row to list its games. **Explore** opens the line in the
explorer.

The position used is the one right after *your* move N (for White after ply 2N−1, for Black
after ply 2N). Games that ended earlier are left out and counted separately.

Evaluations are saved in `data/evals.json`, one per position, and reused by later runs, so
nothing is analyzed twice. An eval is reused when it was searched at least as long as the
current setting. Asking for more time re-analyzes those positions, and the deeper result
replaces the shallower one. Nothing is ever removed from that file. Analysis runs in the server, so it keeps
going if you close or reload the page, and the page picks it up again when reopened. The API
only answers requests from this page on localhost.

## 4. Find your blunders

Start the server the same way (`Open Analysis.cmd`) and click **Blunders** at the top.

1. Pick the games: **Last games** (your most recent *N* that match the other options) or
   **Date range**, plus **I play** (White, Black or Both), the **time controls** and the **site**.
   **Skip the first** *N* moves (default 5) leaves out your first moves of each game, the
   opening: they aren't checked and their positions aren't analyzed. Set it to 0 to check
   every move.
2. Choose **Seconds per position**, as in Analysis (default 1 s here, from 0.1 to 600).
   Every position of every chosen game is analyzed, so the page shows how many *different*
   positions that is and an **estimated time** of *positions still to analyze × seconds*.
   For scale: a blitz game is about 70 positions, so 50 games at 1 s is roughly an hour.
3. Click **Analyze with Stockfish…** and confirm. Blunders appear while it runs.

A move is a **blunder** when the evaluation from your side drops by **more than** the
threshold (default 3 pawns) between the position before your move and the position after it.
With **Treat evaluations beyond ±10 (and mates) as ±10** on (the default), both evaluations are
clamped to ±10 first, so going from +15 to +11, or from a forced mate to +8, doesn't count,
while walking into a mate or dropping from +2 to −8 does. The threshold and that box only
change how the results are read: no new analysis is needed when you change them.

Each row shows how much was lost, the evaluation before → after your move, the move you
played, Stockfish's best move instead, and the game (Lichess links open at that position).
**Board** opens the position before your move in the explorer. Sort by biggest drop, newest
or oldest game, or time control. Above the table, a line per time control counts blunders
per game among the games that are fully analyzed.

Evaluations are shared with the Analysis view through `data/evals.json` (same rules: reused
when searched at least as long, never deleted), so positions analyzed in one are reused by
the other. The server runs one Stockfish job at a time: while one view's run is going, the
other shows its progress and waits.

## 5. Tactics from your games

The **Tactics** tab turns your own games into puzzles: positions where your opponent's move
gave you a chance and only one move takes it.

A position counts when it was your move in one of your games and:

- the evaluation **just before your opponent's last move** was **+2.00 or worse** for you, and
- **exactly one** of your moves gains **more than 3 pawns** over that evaluation (the next
  best move gains 3 or less), and
- the next best move is **clearly worse** than the solution: at least 2 pawns worse by
  default. The **Next best ≥ 1 / 2 / 3 pawns worse** buttons change this without rescanning,
  because the scan keeps every position that passes the first two rules.

Mates count as huge gains. Positions with only one legal move are skipped.

**Which games.** At the top, choose **All games**, **Last games** (your most recent *N*) or
**Date range**. This decides both which games a scan covers and which puzzles are shown, so
you can pick fewer games before scanning, or narrow the puzzles down later without
rescanning. The line below it says how many of those games aren't scanned yet.

**Scanning.** Click **Scan N games** (needs the local server, as for Analysis). The scan runs
in the server in the background, newest games first, on **10 threads** (10 single-thread
Stockfish engines side by side). To change that, add `"tacticsThreads": 6` (or any number) to
`config.json` and restart the server. Puzzles appear as they're found, so you can start solving right away.
Each game gets a quick pass (30,000 nodes per position) that keeps likely candidates, and
each candidate is then checked again with a deep search (1,000,000 nodes); only positions
that pass the rule at that depth are kept. Searches are node-limited with a cleared hash, so
the same game always gives the same puzzles, whatever the thread count. On an 8-core PC with
10 threads this takes about 0.63 s per game, so roughly 3.5–4 hours for 20,000 games (14
threads is only slightly faster, since an 8-core CPU runs 2 threads per core at reduced speed). **Stop** pauses it; the next scan continues with the
games not done yet, including newly downloaded ones. While an Analysis or Blunders run is
going, the scan waits.

Results are saved in `data/tactics.json` (its own file; the games database is only read).

**Solving.** The board shows the position before your opponent's move, then plays it. Find
the only good move: a wrong move flashes an ✕ and is taken back. **Hint** marks the piece to
move, **Show solution** plays it, **Skip** (or `N`) moves on.

Once solved, the board becomes an analysis board: the evaluation before their move, after
the solution and after the next best move, what you played in the actual game, a link to the
game, and live Stockfish lines (3 lines, your side's view) for whatever position you're
looking at. Move pieces freely to explore, click a line to play its first move, use ← → to
step and ↑ to go back to the puzzle. **Next puzzle** picks another one at random, preferring
ones you haven't solved yet (remembered in your browser). Filter by color, or show only the
puzzles you **missed in the game**.

**Download FENs** (next to the puzzle count) saves the puzzles matching your current filters
to a `.fen` file, one FEN per line: each is the position you're to move in, after your
opponent's move, so you can load them into another chess program. The move numbers at the
end of each FEN aren't the real ones from the game.

## Tests

```bash
node test/explorer.test.mjs
node test/blunders.test.mjs
node test/tactics.test.mjs
node test/tactics-fen.test.mjs
```

The first replays every game with chess.js and checks the explorer's counts for every position
against that brute-force count, with several filter combinations. The second checks the
positions the blunder finder uses against chess.js, its game filters, and the blunder rule
(threshold, the ±10 cap, mates, Black's side) on made-up evaluations. The third checks the
tactics rule on made-up evaluations and, if Stockfish is found, scans a few short games
(one with a hanging queen, one quiet). The fourth checks the **Download FENs** export:
promotions, en passant, castling, checks and broken puzzles, then every saved puzzle in
`data/tactics.json` (legal, the right side to move, the solution playable).

## Files

| Path | What |
|---|---|
| `download.mjs` | Downloader: chess.com + Lichess → `data/games.json` and `data/games.js` |
| `src/main.js` | Explorer UI (board, move table, filters) |
| `src/explorer.js` | Position index and statistics |
| `src/index.html`, `src/style.css` | Page and styles; `build.mjs` copies/bundles them |
| `src/analysis.js` | Analysis view (selection, estimate, results) |
| `src/blunders.js`, `src/blunders-core.js` | Blunders view, and the move collection and blunder rule it uses |
| `src/download.js` | Download view (usernames, download progress) |
| `src/tactics.js`, `tactics.mjs` | Tactics view (puzzles, analysis board), and the background scan in the server |
| `src/tactics-fen.js` | FENs for the Tactics **Download FENs** button |
| `serve.mjs`, `engine.mjs` | Local server with the analysis API, and the Stockfish (UCI) wrapper |
| `build.mjs` | Build script (also turns `openings/*.tsv` into `src/openings-data.json`) |
| `openings/` | Lichess opening names (`a.tsv`–`e.tsv`) and the script that indexes them |
| `data/` | Your games, backups, `evals.json` and `tactics.json` (git-ignored) |
| `config.json` | Your usernames and Stockfish path (git-ignored) |

## Credits and licenses

The built page (`dist/`) bundles the following open-source software:

- **[chessground](https://github.com/lichess-org/chessground)** 9.2.1, the Lichess board UI,
  © Thibault Duplessis and contributors, **GPL-3.0-or-later**. Its assets include the
  Lichess "brown" board theme.
  License: [`licenses/chessground-GPL-3.0.txt`](licenses/chessground-GPL-3.0.txt)
- **cburnett piece set** (shipped in chessground's `chessground.cburnett.css`), by
  Colin M.L. Burnett, licensed **GPLv2+** (as used by Lichess; see
  [lichess-org/lila COPYING.md](https://github.com/lichess-org/lila/blob/master/COPYING.md)).
- **[chess.js](https://github.com/jhlywa/chess.js)** 1.4.0, move generation and PGN parsing
  (in the page and in the downloader), © Jeff Hlywa, **BSD-2-Clause**.
  License: [`licenses/chess.js-BSD-2-Clause.txt`](licenses/chess.js-BSD-2-Clause.txt)
- **[Stockfish](https://stockfishchess.org)** (GPL-3.0), © the Stockfish developers. It is
  **not included** here. You download it yourself, and it runs as a separate program that the
  local server talks to over the UCI protocol.
- **[Lichess opening names](https://github.com/lichess-org/chess-openings)** (`openings/*.tsv`,
  commit `3ba6b20`, November 2026), © the Lichess contributors, dedicated to the public domain
  under **CC0-1.0**. Used for the opening names in the analysis table.
- **[esbuild](https://github.com/evanw/esbuild)** (MIT), used only at build time. It is not
  included in the built app.

Because the built bundle contains GPL-3.0 code, this project as a whole is distributed under
**GPL-3.0-or-later**.

Game data comes from the [chess.com Published-Data API](https://www.chess.com/news/view/published-data-api)
and the [Lichess API](https://lichess.org/api). Your downloaded games stay on your computer.
