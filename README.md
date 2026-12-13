# StratChessUI

A browser chess app served from a Windows machine to the phones and tablets of one household, on
the home network or from away through Cloudflare Access. It talks to engines over UCI only, so any
UCI engine can be an opponent; it is built around
[StratChess](https://github.com/theEscape2207/StratChess), whose beginner levels it calibrates.

Requirements, decisions and milestones: [`docs/Requirements.md`](docs/Requirements.md).

Each paired browser plays its own game against an engine, as white or black, from the standard
start or any FEN, limited by depth or move time or at a beginner level. The server decides every
move and result, automatic draws included. For learning there are hints, takebacks, a verdict on
each of your moves with the better one when you missed it, and a review of the finished game,
where you can try other moves on the board, or play out the better line, with a live engine search
of each position behind Analyse; Copy PGN takes a game elsewhere. For engine work, the live search
and the UCI transcript wait behind More.

## Quick start

On the Windows machine that will serve it, with Node 26 and Git:

```powershell
git clone https://github.com/theEscape2207/StratChessUI
cd StratChessUI
npm ci
npm run build
```

1. Configure an engine profile ([Engines](#engines)).
2. `npm start`, open `http://localhost:8080` and enter the pairing code the console prints.
3. To play from a phone, open the firewall ([Play from a phone](#play-from-a-phone)).

## Host directory

`engines.json`, `pairings.json` and `games.json` live outside the checkout, so every worktree shares
one set of engines, paired browsers and saved games: `%APPDATA%\StratChessUI` on Windows, otherwise
`$XDG_CONFIG_HOME/stratchess-ui` or `~/.config/stratchess-ui`. `STRATCHESS_UI_HOME` overrides it.

## Engines

Engines are configured on the host only, in `engines.json` in the host directory (copy
`engines.example.json`). Relative paths resolve against the file. Threads and Hash are capped by
the server. The new-game form starts on the first profile. The server logs each engine's `id name`
when it starts, so a log shows which build ran, and the engine's strip shows it during a game.

A profile with `"levels": true` also plays the beginner opponent's levels, which are calibrated for
StratChess only. Point it at the same release as the normal profile: adopting a release rechecks
the levels (#94).

A profile with `"elo"` plays only at that reduced strength: StratChess's `UCI_Elo`, in the range the
engine announces, measured against Stockfish 19 rather than people (#160 compares it with the
levels). It is on for the opponent's own moves alone, which take at most 3 seconds, so feedback and hints keep full strength.
Set it with `elo`: the server refuses `UCI_LimitStrength` and `UCI_Elo` in `options`. The form
offers no limit for it (#160).

A profile with `"analysis": true` searches the positions of a finished game in review, 8 seconds
each, and is not offered as an opponent; at most one profile may have it, and not with `levels`.
Give it more Threads and Hash than the play profiles. Its engine starts with the first request,
takes one of the engine slots (below), and stops when review asks, when the browser disconnects,
and 60 seconds after its last search.

Run StratChess from a [release](https://github.com/theEscape2207/StratChess/releases), not a local
build. Download it next to `engines.json` (PowerShell), then point the profile's `executable` and
`cwd` at that folder; the release is one `.exe` that needs nothing else there:

```powershell
gh release download v0.10.0 -R theEscape2207/StratChess -D "$env:APPDATA\StratChessUI\engines\stratchess-0.10.0"
```

Check a profile against the real engine with:

```sh
npm run probe-engine -- stratchess
```

To adopt a new release, repeat this and re-check `docs/Requirements.md` → StratChess UCI behaviour,
which names the release it was checked against.

## Pairing

The server prints a six-digit pairing code to its console, or to `server.log` when it runs as a
scheduled task (below); a browser enters it once and keeps a
token. The code changes after each pairing and after five wrong attempts. Pairings are kept in
`pairings.json` in the host directory (above); delete an entry, or the file, to revoke a browser.
It applies the next time that browser connects, and its game is dropped at the next start.

Each paired browser has its own game, held until that browser starts another, so a locked phone, a
lost connection or a server restart does not lose it. 60 seconds after the connection drops the
engine stops, once any search it is running finishes, and it restarts for the next move. At most 4
engines run at once; past that a new game, or a move needing a restart, is refused with a reason.

Games are saved in `games.json` in the host directory, which holds pairing tokens: keep it private.
A game whose profile has gone from `engines.json`, or no longer plays its strength, comes back over;
put the profile back and restart to play on. A game stopped by an engine failure also plays on after
a restart. A file the server cannot read is renamed to `games.json.bad`, and the server starts
without those games.

## Play from a phone

1. Configure an engine profile (above) and check it with `probe-engine`.
2. Once, from an elevated PowerShell, open the port to the home network:
   `pwsh -ExecutionPolicy Bypass -File scripts\firewall.ps1` (`-Port` if `PORT` is not
   8080; `-Remove` undoes it). The rule covers Private networks and the local subnet only.
3. `npm run build && npm start`. The console lists this machine's addresses and the pairing code.
4. On a phone on the same Wi-Fi, open the address of the Wi-Fi or Ethernet adapter (not a
   `vEthernet` one from WSL or Hyper-V) and enter the code.

If the page does not load:

- The firewall script warns when the network is Public, or when Windows's first-run prompt for
  `node.exe` left program-wide rules (a Block one wins over the script's rule); fix what it prints.
- The phone must be on the same subnet: a guest Wi-Fi network usually is not.
- `unknown host` means the phone used a name the server does not know, such as `pc.fritz.box`:
  add it with `EXTRA_HOSTS=pc.fritz.box`.

## Start with Windows

To have the server start at boot with nobody logged on, run from an elevated PowerShell in the
main checkout, after `npm run build`:

```powershell
pwsh -ExecutionPolicy Bypass -File scripts\startup-task.ps1 -ExtraHosts pc.fritz.box
```

`-Port` and `-ExtraHosts` take the place of `PORT` and `EXTRA_HOSTS`; run the script again to
change them, or with `-Remove` to delete the task. It registers and starts the `StratChessUI`
task, whose settings go to `server.env` and whose output, the pairing code included, to
`server.log`, both in the host directory; the log is replaced at each start. To update, stop the
task (`Stop-ScheduledTask StratChessUI`, elevated), pull and build, then start it again.

## Play away from home

A Cloudflare Tunnel carries a hostname on the owner's domain to the server on localhost, and
Cloudflare Access lets through only the email addresses listed in its policy, so nothing listens on
the internet and phones need only a browser. Setup, adding and removing players, and keeping
`cloudflared` current: [`docs/remote-access.md`](docs/remote-access.md).

A pairing and its game belong to the address they were made on: a player who uses the tunnel's
hostname at home too keeps one game.

## Develop

Requires Node 26 (`.nvmrc`); the scripts in `scripts/` require PowerShell 7.6 (`pwsh`).

```sh
npm run build && npm start   # http://<this-machine>:8080, reachable from the LAN
npm run dev                  # Vite on localhost:5173 with hot reload; proxies to `npm start` on 8080, whatever PORT says
npm run lint                 # ESLint + Prettier check (`npm run format` fixes formatting)
npm run typecheck
npm test                     # Vitest
npm run e2e                  # Playwright, desktop and phone; first run: npx playwright install chromium
```

`PORT` changes the port; `EXTRA_HOSTS` (comma-separated) adds Host names beyond localhost, this
machine's name and its IPv4 addresses. `FAKE_ENGINE=legal` replaces the configured engines with
the test engine (`packages/server/src/uci/fake-engine.ts`), as Playwright does; with it,
pairings and games are not saved and `PAIRING_CODE` fixes the code.

Coding agents start at [`CLAUDE.md`](CLAUDE.md) (Claude) or [`AGENTS.md`](AGENTS.md) (Codex);
project skills live in `.claude/skills/`, with Codex adapters in `.agents/skills/`.

### Layout

| Package           | Role                                                                    |
| ----------------- | ----------------------------------------------------------------------- |
| `packages/shared` | chessops rules and the WebSocket protocol, used by both sides           |
| `packages/server` | Fastify: owns the game, serves the built client, Host/Origin allowlists |
| `packages/client` | React + Vite; Chessground board as a thin view                          |

The server runs TypeScript directly on Node 26 (type stripping), so it has no build step. Write
erasable TypeScript only (no `enum`, no parameter properties) and import with `.ts` extensions.

### Test a worktree from a phone

A test server runs a worktree's build beside the live one, so nobody's game stops. It listens on
port 8081 with a host directory of its own, `%APPDATA%\StratChessUI-Test`, sharing no pairings,
settings or log with the live server. It is reachable from the home network only, never through
the tunnel.

Once, from an elevated PowerShell, open its port under a rule of its own (`-Test -Remove` deletes
that rule and leaves the main one):

```powershell
pwsh -ExecutionPolicy Bypass -File scripts\firewall.ps1 -Test
```

Then, in the worktree, after `npm ci`:

```powershell
pwsh -ExecutionPolicy Bypass -File scripts\test-server.ps1
```

It builds, starts the server in the console and prints the pairing code; Ctrl+C stops it. The
first run copies the live `engines.json` and links the live `engines` folder; after that the test
server's `engines.json` is its own. The phone pairs once on the test address
(`http://<this-machine>:8081`): a pairing belongs to the address it was made on, and the directory
is the same from every worktree.

## License

GPL-3.0-or-later, as required by Chessground and chessops. See [LICENSE](LICENSE).
