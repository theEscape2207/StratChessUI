// A stand-in UCI engine for tests, replaying lines recorded from StratChess (main, 2026-10-26).
// Run as `node fake-engine.ts [--mode=<mode>]`. Modes:
//   normal          behaves like StratChess
//   no-uciok        never finishes the handshake
//   crash-on-go     exits as soon as a search starts
//   ignore-stop     never answers `stop` (and searches forever)
//   legal           like normal, but answers the first legal move, so whole games can be played
//   chatty          like legal, with 1100 info strings in the handshake, the last 2000 characters
//   no-id-name      like normal, but the handshake has no `id name`
//   ignore-quit     like legal, but stays up after `quit` until it is killed
//   scored          scores a position by material for the side to move, plus `--bias=<cp>`, or as
//                   `mate 1` when it has one; a mated or stalemated root answers `bestmove 0000`.
//                   Its PV is the best move, then first legal moves, 12 plies in all
//   scoreless       like scored, but its info line has no score
// With `--hold=<uci>`, a `go` for a position whose moves include that move runs until `stop`; with
// `--hold-depth=<n>` as well, only a `go depth <n>` does.
// With `--loss=<uci>:<cp>[,...]`, the scored modes score a position that move led to as so much
// better for the side to move: the move lost that much.
// With `--hash-max=<MiB>`, advertises a different Hash upper bound.
// It announces UCI_LimitStrength and UCI_Elo, unless given `--no-limit-strength`, and plays the same
// either way.
// It announces MultiPV, unless given `--no-multipv`. At MultiPV above 1 the scored modes rank the
// legal moves in order, the first as rank 1, each later one scored as a search after it would be.
import { createInterface } from 'node:readline';
import {
  applyUciMove,
  legalDests,
  legalMoves,
  materialBalance,
  outcome,
  START_FEN,
  turn,
} from '@stratchess-ui/shared';

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const mode = arg('mode') ?? 'normal';
const bias = Number(arg('bias') ?? 0);
const hold = arg('hold');
const holdDepth = arg('hold-depth');
const losses = new Map(
  (arg('loss') ?? '')
    .split(',')
    .filter(Boolean)
    .map((loss) => loss.split(':'))
    .map(([uci, cp]) => [uci!, Number(cp)]),
);
const scored = mode === 'scored' || mode === 'scoreless';
const noMultiPv = process.argv.includes('--no-multipv');
const noLimitStrength = process.argv.includes('--no-limit-strength');

const HANDSHAKE = [
  'id name StratChess',
  'id author Thees',
  'option name Threads type spin default 1 min 1 max 32',
  `option name Hash type spin default 192 min 1 max ${arg('hash-max') ?? '1536'}`,
  'option name SingularExtensions type check default true',
  'option name Contempt type spin default 0 min 0 max 100',
  ...(noMultiPv ? [] : ['option name MultiPV type spin default 1 min 1 max 218']),
  ...(noLimitStrength
    ? []
    : [
        'option name UCI_LimitStrength type check default false',
        'option name UCI_Elo type spin default 907 min 907 max 2355',
      ]),
];

const SEARCH = [
  'info depth 1 seldepth 1 score cp 36 nodes 20 nps 20000 hashfull 0 time 0 pv e2e4',
  'info depth 2 seldepth 4 score cp 0 nodes 95 nps 95000 hashfull 0 time 0 pv e2e4 e7e5',
  'info depth 3 seldepth 7 score cp 29 nodes 798 nps 798000 hashfull 0 time 0 pv d2d4 d7d5 g1f3',
];
const SEARCH_END = [
  'info depth 3 seldepth 7 score cp 29 nodes 798 nps 798000 hashfull 0 time 0 pv d2d4 d7d5 g1f3',
  'info string treenodes main 751 qs 47',
];

const SCORED_PV_PLIES = 12;

const STALEMATE = '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1';
// In any mode, a game from here crashes the engine on its first search.
const CRASH = '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1';

const out = (line: string) => process.stdout.write(`${line}\n`);

let searching: { timer?: NodeJS.Timeout } | undefined;
let position = 'startpos';
let multiPv = 1;

function finishSearch() {
  if (!searching) return;
  clearTimeout(searching.timer);
  searching = undefined;
  if (scored) return finishScored();
  SEARCH_END.map(withLegalPv).forEach(out);
  // Encodes the position it searched, so tests can tell which search a bestmove belongs to.
  if (position.includes(STALEMATE)) out('bestmove 0000');
  else if (mode === 'legal' || mode === 'chatty' || mode === 'ignore-quit')
    out(`bestmove ${firstLegalMove(position)}`);
  else out(`bestmove ${position.includes('moves') ? 'g8f6' : 'b1c3'}`);
}

/** A depth 1 answer for the scored modes, scoring the position from the side to move. */
function finishScored() {
  const replayed = replay(position);
  const fen = 'fen' in replayed ? replayed.fen : START_FEN;
  const moves = legalMoves(fen);
  if (moves.length === 0) {
    out(`info depth 0 score ${outcome([fen]) ? 'mate 0' : 'cp 0'}`);
    return out('bestmove 0000');
  }
  const mates = moves.some((m) => outcome([m.fen])?.termination === 'checkmate');
  const cp = scoredCp(fen, movesOf(position).at(-1));
  const score = mode === 'scoreless' ? '' : mates ? ' score mate 1' : ` score cp ${cp}`;
  if (multiPv === 1) {
    out(`info depth 1 seldepth 1${score} nodes 1 pv ${scoredPv(moves[0]!).join(' ')}`);
  } else {
    // Rank 1 as at MultiPV 1; a later rank as the search of the position its move leads to scores it.
    moves.slice(0, multiPv).forEach((move, k) => {
      const rankScore = k === 0 || !score ? score : ` score cp ${-scoredCp(move.fen, move.uci)}`;
      const pv = scoredPv(move).join(' ');
      out(`info depth 1 seldepth 1 multipv ${k + 1}${rankScore} nodes 1 pv ${pv}`);
    });
  }
  out(`bestmove ${moves[0]!.uci}`);
}

/** The scored modes' score of `fen` for the side to move, reached by the move `last`. */
function scoredCp(fen: string, last: string | undefined): number {
  const material = (turn(fen) === 'white' ? 1 : -1) * materialBalance(fen) * 100;
  return material + bias + (losses.get(last ?? '') ?? 0);
}

/** The best move, then first legal moves in a row: a PV longer than MoveFeedback shows. */
function scoredPv(best: { uci: string; fen: string }): string[] {
  const pv = [best.uci];
  let fen = best.fen;
  while (pv.length < SCORED_PV_PLIES) {
    const move = firstLegalMoveFrom(fen);
    if (!move) break;
    pv.push(move);
    fen = (applyUciMove(fen, move) as { fen: string }).fen;
  }
  return pv;
}

function movesOf(command: string): string[] {
  return command.split(' moves ')[1]?.split(' ') ?? [];
}

/** Plays a `position` command's moves, failing on any StratChess would reject. */
function replay(command: string): { fen: string } | { illegal: string } {
  const [setup, moves = ''] = command.split(' moves ');
  let fen = setup!.startsWith('position fen ') ? setup!.slice(13) : START_FEN;
  for (const move of moves.split(' ').filter(Boolean)) {
    const result = applyUciMove(fen, move);
    // Standard UCI castles king two squares; king-takes-rook is chessops' form, not StratChess's.
    if (!result.ok || castlesOntoRook(fen, move)) return { illegal: move };
    fen = result.fen;
  }
  return { fen };
}

function castlesOntoRook(fen: string, move: string): boolean {
  const pieceAt = (square: string) => {
    const row = fen.split('/')[8 - Number(square[1])]!.replace(/\d/g, (n) => '.'.repeat(+n));
    return row[square.charCodeAt(0) - 'a'.charCodeAt(0)];
  };
  const [from, to] = [pieceAt(move.slice(0, 2)), pieceAt(move.slice(2, 4))];
  return (from === 'K' && to === 'R') || (from === 'k' && to === 'r');
}

/**
 * The recorded PVs are from the start position; elsewhere a line's PV becomes as many first legal
 * moves in a row, so the PV a test sees is always legal from the position searched.
 */
function withLegalPv(line: string): string {
  const [head, pv] = line.split(' pv ');
  const replayed = replay(position);
  if (pv === undefined || 'illegal' in replayed || replayed.fen === START_FEN) return line;
  let fen = replayed.fen;
  const moves: string[] = [];
  const plies = pv.split(' ').length;
  while (moves.length < plies) {
    const move = firstLegalMoveFrom(fen);
    if (!move) break;
    moves.push(move);
    fen = (applyUciMove(fen, move) as { fen: string }).fen;
  }
  return moves.length ? `${head} pv ${moves.join(' ')}` : head!;
}

function firstLegalMove(command: string): string {
  const replayed = replay(command);
  if ('illegal' in replayed) return '0000';
  return firstLegalMoveFrom(replayed.fen) ?? '0000';
}

function firstLegalMoveFrom(fen: string): string | undefined {
  for (const [from, dests] of legalDests(fen)) {
    const move = `${from}${dests[0]}`;
    return applyUciMove(fen, move).ok ? move : `${move}q`;
  }
  return undefined;
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const [command] = line.split(' ');
  if (searching && command !== 'stop' && command !== 'isready' && command !== 'quit') {
    out(`info string ${command}: ignored, a search is in progress -- send 'stop' first`);
    return;
  }
  switch (command) {
    case 'uci':
      HANDSHAKE.filter((l) => mode !== 'no-id-name' || !l.startsWith('id name')).forEach(out);
      if (mode === 'chatty') {
        for (let i = 0; i < 1100; i++) out(`info string chatter ${i}`);
        out(`info string ${'x'.repeat(2000 - 'info string '.length)}`);
      }
      if (mode !== 'no-uciok') out('uciok');
      break;
    case 'isready':
      out('readyok');
      break;
    case 'setoption': {
      const match = /^setoption name MultiPV value (\d+)$/.exec(line);
      if (match && !noMultiPv) multiPv = Number(match[1]);
      break;
    }
    case 'position': {
      if (line.startsWith('position fen ') && line.split(' ').length < 8) {
        out('info string position: rejected FEN, board reset to the starting position');
        position = 'startpos';
        break;
      }
      const replayed = replay(line);
      if ('illegal' in replayed) {
        out(`info string position: illegal move '${replayed.illegal}', move list not applied`);
        position = 'startpos';
      } else {
        position = line;
      }
      break;
    }
    case 'go': {
      if (mode === 'crash-on-go' || position.includes(CRASH)) process.exit(3);
      searching = {};
      const held = hold !== undefined && movesOf(position).includes(hold);
      if (held && (!holdDepth || line === `go depth ${holdDepth}`)) break;
      if (scored) {
        finishSearch();
        break;
      }
      SEARCH.map(withLegalPv).forEach(out);
      const movetime = /movetime (\d+)/.exec(line);
      if (mode === 'ignore-stop') break;
      if (movetime) searching.timer = setTimeout(finishSearch, Number(movetime[1]));
      else if (/depth/.test(line)) finishSearch();
      break;
    }
    case 'stop':
      if (mode !== 'ignore-stop') finishSearch();
      break;
    case 'quit':
      if (mode !== 'ignore-quit') process.exit(0);
  }
});
