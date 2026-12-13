# Web chess UI: requirements

Status: requirements agreed 2026-10-25; Milestones 1, 2 and 3 done. Moved here from the engine
repository (`theEscape2207/StratChess`, PR 915).

**Next task:** not set; the backlog is GitHub Issues. Engine issues below follow when a change needs
them; they live in the engine repository.

## Intent

A browser chess app served from the Windows dev machine to phones and tablets on the home network.
It proves StratChess end to end, then becomes the owner's engine workbench, then a place where the
owner's daughter and other beginners play and learn. It talks to engines over UCI only, lives in a
separate open-source repository, and has no commercial goal.

## Confirmed requirements

- **Platform:** local server on Windows only; engines run on the host; devices use a browser over
  the LAN, or from anywhere through Cloudflare Access (#99).
- **Integration:** UCI only; no coupling to engine code.
- **Control:** one game per paired browser, so no device blocks another and two people can play at
  once. A game cannot move between devices, and two people sharing a browser share a game. At most
  4 engines run at once, as each can hold many threads and much memory; past that a new game is
  refused with a reason. No user accounts. A browser pairs through a code shown on the host. This
  is an accepted, clunky compromise; revisit for Play (#16).
- **Session:** a game is held until its browser replaces it, however long the browser is away and
  across server restarts. Only the current game is kept, with no history of past ones. Timed games
  that survive a reconnect are backlog.
- **Priority:** human vs engine, then analysis/statistics, then engine vs engine (single
  configurable games, including Stockfish; batches later).
- **Clocks and difficulty:** human untimed; StratChess limited by depth or time, playing a level of
  the beginner opponent, or at a reduced strength the host sets. None is ever presented as Elo.
- **Statistics:** standard UCI output first, StratChess-specific statistics later.
- **Playing aids:** legal moves enforced from M1; legal-move highlighting in M2; takebacks and hints
  in M3. A takeback returns to the human's previous turn, not one ply (#69).
- **Positions:** standard start in M1; FEN input in M2, including positions copied from puzzle sites.
  A loaded FEN preselects the side to move for the human (still changeable); an engine to move
  starts at once.
- **Distribution:** separate GitHub repository with CI; new dependencies acceptable; GPL-3.0, matching
  the engine.

## Milestones

| Milestone           | Audience            | Scope                                                                                                                                 | Done when                                                                                                                                                                                                  |
| ------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Initial gameplay | Owner               | Raw UI, standard start, human vs StratChess, depth/time limit, LAN access, pairing                                                    | A full game played from a phone finishes with the correct result, covering promotion choice, castling, en passant, checkmate, stalemate and automatic draws                                                |
| 2. Technical        | Owner               | Board, move list, side selection, FEN load/copy, engine profile and limits, live search info, UCI transcript, legal-move highlighting | Any valid FEN can be loaded and played from; an invalid FEN is rejected with a reason; live depth/score/nodes/PV shown; promotion, stalemate and automatic draws confirmed from a phone (deferred from M1) |
| 3. Play             | Daughter, beginners | Simple controls, understandable difficulty choice, technical detail hidden, takebacks, hints                                          | A beginner can win against the easiest setting, and use hints and takebacks without help                                                                                                                   |

M2 and M3 share one screen: the technical detail waits behind a collapsed More in the sidebar,
which each browser remembers open or closed (#76). No separate view, no configurable dashboard.

## Decisions (agreed 2026-10-25)

| Decision            | Choice                                                                                                                  | Why                                                                                                                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend             | Node + TypeScript, Fastify for HTTP/WebSocket                                                                           | One language end to end; chessops runs the rules on both server and browser; a single-engine UCI controller is small. python-chess saves protocol work but adds a second runtime |
| Board               | Chessground                                                                                                             | Lichess's board: proven touch handling on phones, arrows and square highlights for hints, PV and legal moves. Framework-neutral, so it needs a thin wrapper component            |
| Rules               | chessops                                                                                                                | Same author as Chessground and designed to pair with it; FEN/SAN/UCI notation, PGN trees for later analysis. chess.js is a simpler fallback                                      |
| Frontend            | React + Vite + TypeScript                                                                                               | Widest choice of UI components; Chessground removes React's board advantage, so Svelte is an equal alternative                                                                   |
| Transport security  | Plain HTTP/WS on the home LAN; HTTPS to Cloudflare for remote play                                                      | Self-signed certificates on phones (iOS especially) cost more than the threat they address. Remote traffic is encrypted to the edge and through the tunnel to localhost          |
| Pairing persistence | Browser keeps its token until revoked on the host                                                                       | One code per device, not per game                                                                                                                                                |
| Disconnect          | Hold the game; 60 s after the socket closes, end the engine once its search ends; restart it when next needed           | Phones drop sockets when locked and networks drop; a game is cheap to hold, while an engine holds a slot, its Hash and a lock on its executable                                  |
| Saved games         | `games.json`, rewritten after every change; a game comes back engineless, its turn resumed once its browser connects    | No orderly shutdown exists to save at, and a crash must lose nothing. Resuming at startup would start engines for nobody (#164, 2026-12-13)                                      |
| Saved game's engine | Matched by profile ID; a game whose profile is gone, or cannot play its strength, comes back over until that is fixed   | Adopting an engine release is a main reason to restart, so a new executable under the same ID plays on (#164, 2026-12-13)                                                        |
| UCI transcript      | Read-only                                                                                                               | Typed commands could desync the controller, which owns `position`/`go`/`stop`, and each would need the CR/LF guard and an allowlist                                              |
| Remote access       | Cloudflare Tunnel to localhost, behind an Access email allow-list                                                       | No inbound port and nothing installed on a phone. Costs the domain's renewal; the Zero Trust Free plan needs a payment card on file. Tailscale is the fallback (#99, 2026-11-14) |
| Beginner opponent   | The server scores every legal move with `go depth 1`, then chooses one by level                                         | Stock limits punish every blunder, even at `depth 1`. Plain UCI needs no engine change, and a level is a data change. Calibrated for StratChess only (#94, 2026-11-04)           |
| Reduced strength    | A profile's `elo` plays the opponent's own moves at that `UCI_Elo`, within 3 s; nothing else is limited                 | Fills the gap from level 5 to full strength on the engine's measured scale. Limited, the engine reports its weakened pick as best (#160, 2026-12-07)                             |
| Move verdicts       | The game's own engine searches before and after each human move; off unless asked, and the form asks unless told not to | The opponent's search is too weak to judge; a second process takes a slot and a Hash. Win chance given up decides: raw pawns fault a pawn lost in a won game (#91, 2026-11-16)   |
| Win-chance curve    | Lichess's curve, its steepness rescaled to StratChess's centipawns (0.00709); Lichess's thresholds                      | StratChess at depth 10 scores about half what Stockfish 19 does at depth 18, so Lichess's curve would understate every drop. Noise stays under the thresholds (#114, 2026-11-29) |
| Great move          | The engine's best move when the second-best gives up 10 points or more, both from a MultiPV 2 position search           | Both scores come from one search, as a second search's noise would decide it. A rank-2 move takes its score from there too, so the two verdicts agree (#120, 2026-11-23)         |
| Opening praise      | No praise for the human's first moves from the standard start; faults still show; a FEN game has no opening             | Every sensible opening move is close to the engine's best, so praise there is noise; an opening book waits (#111, 2026-11-16)                                                    |
| Hints               | The verdicts' position search gives the move: the piece first, then the arrow; three hinted turns a game, none refunded | A plain search, so a level's mistakes stay out; staged, so a beginner can still find the move. A hinted move earns no praise (#68, 2026-11-17)                                   |
| Move feedback       | The verdicts' scores, and the best move's line only when another move was played; a best move shown counts as hinted    | A line after the move played would hand out the next turn's hint; without the rule, Undo turns any fault into a free best (#92, 2026-11-22)                                      |
| Alternative best    | A best move that the move played outscored in its own search is "the alternative", with no ★; verdicts unchanged        | Two searches at different depths disagree by noise; the owner watches it before verdicts change (#127, 2026-11-24)                                                               |
| Mate                | A move that mates shows a # badge and "is checkmate"; one the engine did not rank first is best, with no best line      | Nothing beats a mate; "excellent" and "Best was" beside one read as wrong (#127, 2026-11-24)                                                                                     |
| Review analysis     | A host `analysis` profile, not an opponent, searches a finished game's ply, or a side line from it, for 8 s             | The play profiles are too weak and the game's engine has quit. Only a finished game, so hint and praise rules hold. Never a FEN: it hides repetitions (#125, #169, 2026-12-13)   |
| Analysis lifecycle  | Started by the first request; quit on stop, disconnect or 60 s idle; final lines kept per ply, and for 64 side lines    | A phone left on review would hold a slot, and a restart costs about 130 ms. Stepping back and forth is the main use, so a ply is searched once (#125, #169, 2026-12-13)          |
| Side line           | One, in the browser only; a request carries its moves, up to 100, and the server replays them                           | For trying a move in review: nothing of it enters the game, its verdicts, PGN or saved copy. A tree of saved branches is hard to fit on a phone (#169, 2026-12-13)               |
| PGN export          | Copy PGN in the toolbar, to the clipboard; human verdicts as glyphs, strength as custom tags                            | Keeps a game without a database and opens it in an outside analysis board; a stopgap for the owner, not for GameReview (#65, 2026-11-22)                                         |

## Architecture constraints (independent of stack)

- **The server owns the game.** It holds the position, validates every move and whose turn it is,
  and decides results. The browser validates only for instant feedback. The board widget is a view.
- **The server sends the whole position on every search** (`position ... moves ...`). Takeback and
  FEN load are then just new positions; the engine keeps no game state.
- **Searches carry a generation ID.** A `bestmove` from a cancelled or superseded search is
  discarded.
- **Engine profiles are configured on the host:** executable, arguments, working directory, options.
  Browsers choose a profile ID; they never supply paths or commands. Launch without a shell; no
  administrator rights.
- **Option forms are generated from what the engine announces** (`option name ...`), not
  Stockfish-shaped.
- **Bounded everything:** search duration, Threads, Hash, process count, message size, retained
  transcript; always drain stdout/stderr.
- **Cheap network hygiene:** Windows Firewall Private profile, local subnet only; no port
  forwarding; from outside only through the tunnel, behind Access; Host and WebSocket Origin
  allowlists; reject CR/LF in anything that becomes a UCI command; render engine output as text. Serve built assets; never expose the Vite dev server.

## StratChess UCI behaviour the UI must handle

Checked against release `v0.10.0`: its release notes and the running binary. Update
this when adopting a release labelled `uci-facing`. Adopting any release also rechecks the beginner
opponent's levels, by #94's steps: score values are not part of the engine's UCI contract. Vitest
and Playwright run against the fake engine (`packages/server/src/uci/fake-engine.ts`), so they
prove the UI keeps this contract, not that a release does: that check is `npm run probe-engine`
and this section, by hand.

- **A bad FEN does not fail loudly.** The engine resets to the start position and reports only
  `info string position: rejected FEN ...`. Validate FEN before sending it, and treat that line as
  an error.
- **Commands sent during a search are ignored** (`info string <cmd>: ignored, a search is in
progress`). The controller must send `stop` and wait for `bestmove` before the next `position`.
- **`go` with no limit searches to depth 20.** Always send an explicit limit.
- **A mated or stalemated position answers `bestmove 0000`**, which the controller treats as an
  engine failure. Never search a position the rules already decide, except in review: a draw with
  legal moves left gets a `bestmove`, and a side line may play on past it. The engine also does not
  treat a threefold repetition by history as a draw at the root, so the rules decide that too.
- **`stop` only cancels a search already running.** A turn made of several searches, like the
  beginner opponent's, must check before each one that a takeback or resignation has not ended it.
- **`ucinewgame` clears the hash**, which otherwise lasts from one search to the next. A level's
  depth-1 scores change when a deeper search has left its results there, so the server sends it
  before a level's turn that follows analysis. It also resets the board, which costs nothing as
  every search sends its position.
- Supported limits: `wtime/btime/winc/binc/movestogo`, `depth`, `movetime`, `nodes`, `infinite`.
  No `ponder`, `mate` or `searchmoves`.
- Options: Threads, Hash, `MultiPV` (1–218), `UCI_LimitStrength` with `UCI_Elo` (907–2355), plus
  tuning options from `SearchTuning.def`. No Chess960.
- **`MultiPV` survives `ucinewgame`.** At N > 1 each info line carries `multipv k` and the last
  line before `bestmove` is rank N. So every search sets the value it needs when it differs from the
  last one sent, overriding a profile's, and the opponent always searches at 1.
- **While `UCI_LimitStrength` is on, `bestmove` is the move played, not the best**, depth limits are
  cut short and low values reply almost at once. `UCI_Elo` is measured at `Threads=1` and
  `MultiPV 1`, against Stockfish 19, and is not a rating to show.
- Per-iteration info: `depth seldepth score nodes nps hashfull time pv`, plus `multipv` at N > 1.
  No `currmove`.
- Iteration nodes count the main thread only; the final line counts all threads and quiescence.
- The final info line carries the full PV.
- Engine-specific `info string` lines (`treenodes main N qs N`, search telemetry counters) can
  feed the StratChess statistics view later. TT and profile counters need instrumented builds; show
  them as unavailable, not zero.
- Scores are side-to-move centipawns; normalise the display perspective explicitly. Scores from
  different engines are not comparable.

## Engine issues

Fixed in the engine rather than worked around in the UI:

| Issue                                 | Change                                                                                                | Needed by                          |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------- |
| theEscape2207/StratChess#911 (closed) | Report `nps` and `seldepth`                                                                           | M2                                 |
| theEscape2207/StratChess#912 (closed) | Full PV on the final info line                                                                        | M2                                 |
| theEscape2207/StratChess#94 (closed)  | MultiPV, in `v0.10.0`                                                                                 | The `great` verdict (#120)         |
| theEscape2207/StratChess#913 (closed) | Beginner strength. Closed without an engine change: the beginner opponent runs on the UI server (#94) | M3                                 |
| theEscape2207/StratChess#914          | `currmove`/`currmovenumber` (optional)                                                                | No milestone; M2 closed without it |

## External dependencies

All npm packages, pinned by a committed lockfile. Runtime licenses are GPL-compatible.

| Dependency                                                                                 | Role                                                                   | License    | Update cadence                                 |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ---------- | ---------------------------------------------- |
| Node.js (LTS)                                                                              | Server runtime                                                         | MIT        | New LTS line yearly; each supported ~30 months |
| TypeScript                                                                                 | Language, shared types; held on 6.0 until typescript-eslint supports 7 | Apache-2.0 | Minor releases ~quarterly                      |
| Fastify + `@fastify/static` + `@fastify/websocket`                                         | HTTP, static assets, WebSocket, Host/Origin hooks                      | MIT        | Major every ~2 years                           |
| chessops                                                                                   | Rules on server and browser                                            | GPL-3.0+   | Slow, stable                                   |
| Chessground (`@lichess-org/chessground`; the unscoped `chessground` package is deprecated) | Board                                                                  | GPL-3.0+   | Slow, stable (Lichess-maintained)              |
| React                                                                                      | UI                                                                     | MIT        | Major every ~1-2 years                         |
| _Dev:_ Vite                                                                                | Build, dev server                                                      | MIT        | Major ~yearly                                  |
| _Dev:_ Vitest                                                                              | Unit tests, fake-engine transcripts                                    | MIT        | Tracks Vite                                    |
| _Dev:_ Playwright                                                                          | Browser and touch tests                                                | Apache-2.0 | Monthly; bundles browsers                      |
| _Dev:_ ESLint + Prettier                                                                   | Lint, format                                                           | MIT        | ESLint major ~yearly                           |

Not dependencies: StratChess and Stockfish are separately installed executables, configured as
engine profiles.

## Maintenance

The JavaScript ecosystem changes faster than this repo's C++ dependencies. The churn sits mostly
in build tooling (Vite, ESLint, TypeScript) rather than in the chess or server code.

- **Updates:** Dependabot opens one grouped minor/patch PR per week; merge it when CI is green.
  Take majors deliberately, one at a time. Expect two or three small migrations a year.
- **Urgency is low.** Only the LAN and the email addresses Access lets through can reach the app,
  so a skipped month costs nothing. Quarterly is fine; `npm audit` findings are informational
  unless they affect the server's request handling. `cloudflared` is the exception: it faces the
  internet, so keep it current.
- **Node:** move to the next LTS line about every two years, before the current one reaches end
  of life.
- **Keep the list short.** Every added package is future update work: prefer the platform and the
  libraries above over adding a new one.

## Open questions (later milestones)

- **After M3:** how opponents are named and chosen (#161), left open as a beginner won at the easiest
  setting without it (#74). Hints per game and the verdict thresholds (#114) are tuned from real
  games.
- **Several users:** one game per paired browser serves a household. Accounts, or a game that moves
  between a player's devices, have no milestone.
- **Analysis:** multiple engines; when to build the engine option forms, as profiles on the host set
  options until then.
- **Engine vs engine:** per-side profiles and limits; bundled Stockfish (GPL source obligations) or
  user-supplied binary.
- **Delivery:** documented developer launcher first; installer is a separate requirement. The owner
  starts the server through M3.
- **Accessibility and keyboard** requirements, after M3.

## Research appendix

**Runtime options considered.** Local server with native engines (chosen). Hosted service: brings
accounts, compute and isolation for no stated need. Tauri: desktop packaging only, cannot serve
phones. Browser-only WASM: cannot run native binaries; StratChess would need a WASM build.
Stockfish.js could later be an optional browser opponent; its strength and speed are not comparable
to native.

**Components.**

| Component                                                                 | License    | Notes                                                                       |
| ------------------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------- |
| [react-chessboard](https://github.com/Clariity/react-chessboard)          | MIT        | React, drag/drop, mobile; check touch and promotion in a probe              |
| [cm-chessboard](https://github.com/shaack/cm-chessboard)                  | MIT        | Framework-neutral SVG, markers, promotion, accessibility extension          |
| [Chessground](https://github.com/lichess-org/chessground)                 | GPL-3.0+   | Lichess board; arrows, premoves, excellent touch; combined work must be GPL |
| [chess.js](https://github.com/jhlywa/chess.js)                            | BSD-2      | Rules, legal moves, game end, FEN/PGN                                       |
| [chessops](https://github.com/niklasf/chessops)                           | GPL-3.0+   | Variants, PGN trees; pairs with Chessground                                 |
| [python-chess](https://python-chess.readthedocs.io/en/stable/engine.html) | GPL-3.0+   | Mature async UCI engine management                                          |
| [Mantine](https://mantine.dev/) / [shadcn/ui](https://ui.shadcn.com/docs) | MIT        | UI controls; use a small subset                                             |
| [Playwright](https://playwright.dev/docs/intro)                           | Apache-2.0 | Browser tests: promotion, castling, illegal drops, touch, reconnect         |

The UI is GPL-3.0, so all of the above are usable. Distributing Stockfish binaries still requires
their corresponding source. Board artwork can carry its own attribution terms.

**Reference app.** [En Croissant](https://github.com/franciscoBSalgueiro/en-croissant) (Tauri,
GPL-3.0): desktop only, so it cannot serve phones. Try it for interaction ideas, not as a fork base.
