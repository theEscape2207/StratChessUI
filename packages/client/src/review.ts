import {
  applyUciMove,
  MAX_LINE_PLIES,
  outcome,
  sanToUci,
  type AnalysisUpdate,
  type Color,
  type GameState,
  type Score,
  type Verdict,
} from '@stratchess-ui/shared';

type JudgedMoves = Pick<GameState, 'moves' | 'verdicts' | 'feedback'>;

/**
 * The position after each move of a game, the start first, so `positions[n]` follows `n` moves.
 * Stops at a move that does not apply, which the server never sends.
 */
export function gamePositions(startFen: string, moves: readonly string[]): string[] {
  const positions = [startFen];
  for (const uci of moves) {
    const result = applyUciMove(positions.at(-1)!, uci);
    if (!result.ok) break;
    positions.push(result.fen);
  }
  return positions;
}

/** The board after `step` of the game's moves; the server's own position where the replay fell short. */
export function boardAt(
  game: Pick<GameState, 'fen' | 'moves' | 'lastMove'>,
  positions: readonly string[],
  step: number,
): { fen: string; lastMove?: string } {
  const fen = positions[step];
  if (fen === undefined) {
    return { fen: game.fen, ...(game.lastMove && { lastMove: game.lastMove }) };
  }
  const lastMove = game.moves[step - 1];
  return { fen, ...(lastMove && { lastMove }) };
}

/**
 * Moves tried in review from the game's position after `ply` moves, in standard UCI. The first `at`
 * of them are on the board, always at least one: with none, the board is back in the game.
 */
export type SideLine = { ply: number; moves: readonly string[]; at: number };

/** Where review is: after `step` of the game's moves, or in a side line that returns there. */
export type Place = { step: number; line?: SideLine };

/**
 * The place after a move on the board, which shows `fen`. The next move of the game, or of the side
 * line, steps along it; any other opens a side line, or replaces the rest of the one open.
 */
export function playInReview(
  gameMoves: readonly string[],
  place: Place,
  fen: string,
  uci: string,
): Place {
  const result = applyUciMove(fen, uci);
  if (!result.ok) return place;
  const { step, line } = place;
  if (!line) {
    if (gameMoves[step] === result.uci) return { step: step + 1 };
    return { step, line: { ply: step, moves: [result.uci], at: 1 } };
  }
  const { ply, moves, at } = line;
  const next = moves[at] === result.uci ? moves : [...moves.slice(0, at), result.uci];
  return { step, line: { ply, moves: next, at: at + 1 } };
}

/** A line in SAN from `fen` as standard UCI, up to a move that does not apply. */
function uciMoves(fen: string, sans: readonly string[]): string[] {
  const moves: string[] = [];
  for (const san of sans) {
    const uci = sanToUci(fen, san);
    const result = uci === undefined ? undefined : applyUciMove(fen, uci);
    if (!result?.ok) break;
    moves.push(result.uci);
    fen = result.fen;
  }
  return moves;
}

/**
 * The place with the best line instead of the game's move on the board as a side line: it leaves the
 * game before that move, with the line's first move played.
 */
export function tryBestLine(
  game: Pick<GameState, 'feedback'>,
  positions: readonly string[],
  place: Place,
): Place {
  const { step } = place;
  const ply = step - 1;
  const fen = positions[ply];
  const best = game.feedback?.[ply]?.best;
  const moves = fen !== undefined && best ? uciMoves(fen, best.pv) : [];
  return moves.length ? { step, line: { ply, moves, at: 1 } } : place;
}

/**
 * The place with the live search's line played on from the board, its first move made. It opens a
 * side line, or replaces the rest of the one open.
 */
export function tryEngineLine(place: Place, live: AnalysisUpdate): Place {
  const { step, line } = place;
  const moves = uciMoves(live.fen, live.info.pv ?? []);
  if (!moves.length || !canPlayOn(place)) return place;
  const played = line ? shownMoves(line) : [];
  return {
    step,
    line: {
      ply: line?.ply ?? step,
      moves: [...played, ...moves].slice(0, MAX_LINE_PLIES),
      at: played.length + 1,
    },
  };
}

/** Steps along the game, or along an open side line, whose step 0 is where it left the game. */
export function stepTo({ step, line }: Place, target: number): Place {
  if (!line) return { step: target };
  return target < 1 ? { step: line.ply } : { step, line: { ...line, at: target } };
}

/** Whether the board takes another move: the server searches no side line over `MAX_LINE_PLIES`. */
export function canPlayOn({ line }: Place): boolean {
  return !line || line.at < MAX_LINE_PLIES;
}

/** The side line's moves on the board. */
export const shownMoves = ({ moves, at }: SideLine) => moves.slice(0, at);

export function sideLineBoard(
  positions: readonly string[],
  line: SideLine,
): { fen: string; lastMove?: string } {
  const shown = shownMoves(line);
  return { fen: gamePositions(positions[line.ply]!, shown).at(-1)!, lastMove: shown.at(-1) };
}

/** Set once a side line has no legal move left; a draw by rule can still be played on. */
export type LineEnding = { termination: 'checkmate'; winner: Color } | { termination: 'stalemate' };

export function lineEnding(fen: string): LineEnding | undefined {
  const end = outcome([fen]);
  if (end?.termination === 'stalemate') return { termination: 'stalemate' };
  if (end?.termination !== 'checkmate' || end.result === 'draw') return undefined;
  return { termination: 'checkmate', winner: end.result };
}

// The server stores verdicts and feedback for the human's moves only, `null` on the engine's.

/** The MoveList's score per move: the stored one on each of the human's moves, none on the engine's. */
export function moveScores(game: JudgedMoves): (Score | undefined)[] {
  return game.moves.map((_, ply) => game.feedback?.[ply]?.score);
}

/**
 * The EvalBar's score with the move at index `ply` on the board: the human's latest scored move at
 * or before it, so stepping onto the engine's reply keeps the bar still. Undefined before any.
 */
export function reviewEval(game: JudgedMoves, ply: number): Score | undefined {
  for (let at = ply; at >= 0; at--) {
    const score = game.feedback?.[at]?.score;
    if (score) return score;
  }
  return undefined;
}

/**
 * The engine's best move in standard UCI where the human's move at index `ply` was not it, read in
 * the position the move was played from.
 */
export function bestMoveInstead(
  game: JudgedMoves,
  positions: readonly string[],
  ply: number,
): string | undefined {
  const san = game.feedback?.[ply]?.best?.pv[0];
  const fen = positions[ply];
  return san === undefined || fen === undefined ? undefined : sanToUci(fen, san);
}

/**
 * The live search's latest line where it is about the position on the board: `fen`, reached after
 * `ply` of the game's moves or by a side line from there. Undefined while it is about another
 * position, as just after a step, until the new search reports.
 */
export function liveLine(
  line: AnalysisUpdate | undefined,
  ply: number,
  fen: string,
): AnalysisUpdate | undefined {
  return line?.ply === ply && line.fen === fen ? line : undefined;
}

/** A live line's best move in standard UCI, from the position it searched. */
export function liveBestMove(line: AnalysisUpdate): string | undefined {
  const san = line.info.pv?.[0];
  return san === undefined ? undefined : sanToUci(line.fen, san);
}

export type Tally = Record<Verdict, number>;

/** How many of the human's moves earned each verdict; undefined for a game played without them. */
export function verdictTally(game: JudgedMoves): Tally | undefined {
  if (!game.verdicts) return undefined;
  const tally: Tally = { great: 0, best: 0, excellent: 0, inaccuracy: 0, mistake: 0, blunder: 0 };
  for (const verdict of game.verdicts) if (verdict) tally[verdict]++;
  return tally;
}
