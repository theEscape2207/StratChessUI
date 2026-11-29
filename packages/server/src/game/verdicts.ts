// Verdicts on the human's moves: how much win chance a move gave up against the engine's best. The
// scores come from two searches of the game's own engine, one of the position before the move and
// one of the position after it. The first also ranks the second-best move, which makes the best one
// great when nothing else comes close.
import { START_FEN, type Verdict } from '@stratchess-ui/shared';

/**
 * The analysis searches, the curve and the thresholds. The curve is Lichess's, fitted to Stockfish's
 * centipawns, with its steepness divided by 0.519: StratChess 0.10.0 at depth 10 scores about that
 * fraction of Stockfish 19 at depth 18 (#114's spike). The thresholds are Lichess's: the noise between
 * the two searches crosses one on under 5% of the engine's own best moves. Both are tuned on the
 * owner's games.
 */
export const ANALYSIS: {
  depth: number;
  capMs: number;
  steepness: number;
  excellentBelow: number;
  greatFrom: number;
  openingMoves: number;
  drops: readonly { verdict: Verdict; from: number }[];
} = {
  /**
   * Of the position search, before the move. The reply search, after it, runs one ply shallower, so
   * both scores look equally far ahead from the human's position.
   */
  depth: 10,
  /** A search this stops gives no verdict: its score is from another depth. */
  capMs: 2000,
  steepness: 0.00709,
  /** A move other than the best that drops less than this, in percentage points, is excellent. */
  excellentBelow: 2,
  /**
   * The engine's best move is great when the second-best drops at least this, in percentage points:
   * every other move is then a mistake or worse.
   */
  greatFrom: 10,
  /** The human's first moves from the standard start that get no praise, only faults. */
  openingMoves: 6,
  /** The smallest drop for each verdict, in percentage points, worst first. */
  drops: [
    { verdict: 'blunder', from: 15 },
    { verdict: 'mistake', from: 10 },
    { verdict: 'inaccuracy', from: 5 },
  ],
};

/**
 * The chance of winning in percent, from a score in `scoreCp`'s centipawns: a mate either way is
 * far enough out on the curve to be 100 or 0.
 */
export function winChance(cp: number): number {
  return 100 / (1 + Math.exp(-ANALYSIS.steepness * cp));
}

/**
 * The verdict on the engine's best move, from its score and the second-best move's for the mover.
 * Without a second-best, as with one legal move or an engine that ranks one line, it is only best.
 */
export function bestVerdict(bestCp: number, secondCp: number | undefined): Verdict {
  if (secondCp === undefined) return 'best';
  return winChance(bestCp) - winChance(secondCp) >= ANALYSIS.greatFrom ? 'great' : 'best';
}

/**
 * The verdict on a move that is not the engine's best, from both moves' scores for the mover, or
 * undefined for a drop too large to praise and too small to fault.
 */
export function verdictOf(bestCp: number, playedCp: number): Verdict | undefined {
  const drop = winChance(bestCp) - winChance(playedCp);
  if (drop < ANALYSIS.excellentBelow) return 'excellent';
  return ANALYSIS.drops.find(({ from }) => drop >= from)?.verdict;
}

/** The verdict if it is a fault, for a move that earned no praise: the engine's own, played back. */
export function withoutPraise(verdict: Verdict | undefined): Verdict | undefined {
  return verdict === 'great' || verdict === 'best' || verdict === 'excellent' ? undefined : verdict;
}

/**
 * The verdict to show for the move at `ply`: none for praise in the opening, where every sensible
 * move is close to the engine's best. A game from another position has no opening.
 */
export function withoutOpeningPraise(
  verdict: Verdict | undefined,
  startFen: string,
  ply: number,
): Verdict | undefined {
  // Either colour's own moves so far: white moves first from the standard start.
  const opening = startFen === START_FEN && Math.floor(ply / 2) < ANALYSIS.openingMoves;
  return opening ? withoutPraise(verdict) : verdict;
}
