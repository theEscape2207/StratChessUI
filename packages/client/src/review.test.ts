import { describe, expect, it } from 'vitest';
import { MAX_LINE_PLIES, START_FEN, type GameState } from '@stratchess-ui/shared';
import {
  bestMoveInstead,
  boardAt,
  canPlayOn,
  gamePositions,
  lineEnding,
  liveBestMove,
  liveLine,
  moveScores,
  playInReview,
  reviewEval,
  sideLineBoard,
  stepTo,
  tryBestLine,
  tryEngineLine,
  verdictTally,
  type Place,
} from './review.ts';

const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const AFTER_E4_E5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';

describe('gamePositions', () => {
  it('lists the start position and the one after each move', () => {
    expect(gamePositions(START_FEN, ['e2e4', 'e7e5'])).toEqual([START_FEN, AFTER_E4, AFTER_E4_E5]);
    expect(gamePositions(START_FEN, [])).toEqual([START_FEN]);
  });

  it('stops at a move that does not apply', () => {
    expect(gamePositions(START_FEN, ['e2e4', 'e2e4', 'e7e5'])).toEqual([START_FEN, AFTER_E4]);
  });
});

describe('boardAt', () => {
  const game = { fen: AFTER_E4_E5, moves: ['e2e4', 'e7e5'], lastMove: 'e7e5' };
  const positions = [START_FEN, AFTER_E4, AFTER_E4_E5];

  it('shows each step with the move that led to it, and the start with none', () => {
    expect(boardAt(game, positions, 0)).toEqual({ fen: START_FEN });
    expect(boardAt(game, positions, 1)).toEqual({ fen: AFTER_E4, lastMove: 'e2e4' });
  });

  it("shows the last step, and the server's position where the replay fell short", () => {
    expect(boardAt(game, positions, 2)).toEqual({ fen: AFTER_E4_E5, lastMove: 'e7e5' });
    expect(boardAt(game, [START_FEN], 1)).toEqual({ fen: AFTER_E4_E5, lastMove: 'e7e5' });
  });
});

describe('playInReview', () => {
  const game = ['e2e4', 'e7e5'];

  it("steps along the game on the game's own next move", () => {
    expect(playInReview(game, { step: 0 }, START_FEN, 'e2e4')).toEqual({ step: 1 });
  });

  it('opens a side line on any other move, also after the last', () => {
    expect(playInReview(game, { step: 1 }, AFTER_E4, 'c7c5')).toEqual({
      step: 1,
      line: { ply: 1, moves: ['c7c5'], at: 1 },
    });
    expect(playInReview(game, { step: 2 }, AFTER_E4_E5, 'g1f3')).toEqual({
      step: 2,
      line: { ply: 2, moves: ['g1f3'], at: 1 },
    });
  });

  // 1. e4 e5 left at the start by 1. d4 d5 2. c4, with 1. d4 on the board.
  const AFTER_D4 = 'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1';
  const inLine: Place = { step: 2, line: { ply: 0, moves: ['d2d4', 'd7d5', 'c2c4'], at: 1 } };

  it("steps forward on the side line's next move and keeps the rest", () => {
    expect(playInReview(game, inLine, AFTER_D4, 'd7d5')).toEqual({
      step: 2,
      line: { ply: 0, moves: ['d2d4', 'd7d5', 'c2c4'], at: 2 },
    });
  });

  it('replaces the rest of the side line on any other move', () => {
    expect(playInReview(game, inLine, AFTER_D4, 'g8f6')).toEqual({
      step: 2,
      line: { ply: 0, moves: ['d2d4', 'g8f6'], at: 2 },
    });
  });

  it('keeps castling as the king moving two squares, however the board gave it', () => {
    const fen = '4k3/8/8/8/8/8/8/4K2R w K - 0 1';
    expect(playInReview([], { step: 0 }, fen, 'e1h1').line?.moves).toEqual(['e1g1']);
    expect(playInReview(['e1g1'], { step: 0 }, fen, 'e1h1')).toEqual({ step: 1 });
  });

  it('stays put on an illegal move', () => {
    expect(playInReview(game, inLine, AFTER_D4, 'd7d4')).toBe(inLine);
  });
});

describe('stepTo', () => {
  const place: Place = { step: 5, line: { ply: 4, moves: ['a2a3', 'a7a6', 'b2b3'], at: 1 } };

  it('steps along the game', () => {
    expect(stepTo({ step: 5 }, 3)).toEqual({ step: 3 });
  });

  it('steps within a side line and keeps its moves', () => {
    expect(stepTo(place, 3)).toEqual({ step: 5, line: { ...place.line, at: 3 } });
  });

  it('goes to where the side line left the game from before its first move', () => {
    expect(stepTo(place, 0)).toEqual({ step: 4 });
  });
});

describe('canPlayOn', () => {
  it('stops at the longest side line the server takes', () => {
    const moves = Array.from({ length: MAX_LINE_PLIES }, () => 'a2a3');
    expect(canPlayOn({ step: 500 })).toBe(true);
    expect(canPlayOn({ step: 0, line: { ply: 0, moves, at: MAX_LINE_PLIES } })).toBe(false);
    expect(canPlayOn({ step: 0, line: { ply: 0, moves, at: MAX_LINE_PLIES - 1 } })).toBe(true);
  });
});

describe('sideLineBoard', () => {
  it('shows the moves on the board from where the line left the game', () => {
    const line = { ply: 1, moves: ['e7e5', 'g1f3'], at: 1 };
    expect(sideLineBoard([START_FEN, AFTER_E4], line)).toEqual({
      fen: AFTER_E4_E5,
      lastMove: 'e7e5',
    });
  });
});

describe('lineEnding', () => {
  it('names the side that mated, and a stalemate', () => {
    expect(lineEnding('1R4k1/5ppp/8/8/8/8/r4PPP/6K1 b - - 1 1')).toEqual({
      termination: 'checkmate',
      winner: 'white',
    });
    expect(lineEnding('k7/2Q5/1K6/8/8/8/8/8 b - - 0 1')).toEqual({ termination: 'stalemate' });
  });

  it('lets a draw with moves left be played on', () => {
    expect(lineEnding('k7/8/8/8/8/8/8/K7 w - - 0 1')).toBeUndefined();
    expect(lineEnding('k7/8/8/8/8/8/8/KR6 w - - 100 90')).toBeUndefined();
    expect(lineEnding(START_FEN)).toBeUndefined();
  });
});

type Fixture = Pick<GameState, 'startFen' | 'moves' | 'verdicts' | 'feedback'>;

// 1. e4 e5 2. Nf3 Nc6, the human playing white: e4 was best, Nf3 an inaccuracy where d4 was best.
const judged: Fixture = {
  startFen: START_FEN,
  moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6'],
  verdicts: ['best', null, 'inaccuracy', null],
  feedback: [
    { score: { cp: 30 } },
    null,
    { score: { cp: 20 }, best: { score: { cp: 55 }, pv: ['d4', 'exd4'] } },
    null,
  ],
};
const unjudged: Fixture = { ...judged, verdicts: undefined, feedback: undefined };

// From the position after 1. e4, black to move first, the human playing black: 1... e5 2. Nf3 Nc6.
const blackFirst: Fixture = {
  startFen: AFTER_E4,
  moves: ['e7e5', 'g1f3', 'b8c6'],
  verdicts: ['mistake', null, 'great'],
  feedback: [{ score: { cp: 90 }, best: { score: { cp: 20 }, pv: ['c5'] } }, null, null],
};

describe('moveScores', () => {
  it("gives the human's moves their score and the engine's none", () => {
    expect(moveScores(judged)).toEqual([{ cp: 30 }, undefined, { cp: 20 }, undefined]);
    expect(moveScores(blackFirst)).toEqual([{ cp: 90 }, undefined, undefined]);
  });

  it('gives none in a game played without feedback', () => {
    expect(moveScores(unjudged)).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe('reviewEval', () => {
  it("keeps the human's latest score through the engine's reply", () => {
    expect(reviewEval(judged, 0)).toEqual({ cp: 30 });
    expect(reviewEval(judged, 1)).toEqual({ cp: 30 });
    expect(reviewEval(judged, 3)).toEqual({ cp: 20 });
  });

  it("is empty before the human's first move, and in a game without feedback", () => {
    expect(reviewEval(judged, -1)).toBeUndefined();
    expect(reviewEval(unjudged, 3)).toBeUndefined();
  });

  it('skips a move whose search was capped', () => {
    const capped = { ...judged, feedback: [{ score: { cp: 30 } }, null, {}, null] };
    expect(reviewEval(capped, 2)).toEqual({ cp: 30 });
  });

  it('reads a game black opened on its own moves', () => {
    expect(reviewEval(blackFirst, 1)).toEqual({ cp: 90 });
  });
});

describe('bestMoveInstead', () => {
  const positions = gamePositions(judged.startFen, judged.moves);

  it("reads the best move's SAN in the position the human moved from", () => {
    expect(bestMoveInstead(judged, positions, 2)).toBe('d2d4');
    expect(bestMoveInstead(blackFirst, [AFTER_E4], 0)).toBe('c7c5');
  });

  it("has none where the move played was best, on the engine's moves, and without feedback", () => {
    expect(bestMoveInstead(judged, positions, 0)).toBeUndefined();
    expect(bestMoveInstead(judged, positions, 1)).toBeUndefined();
    expect(bestMoveInstead(unjudged, positions, 2)).toBeUndefined();
  });
});

describe('liveLine', () => {
  const line = { ply: 1, fen: AFTER_E4, info: { depth: 9, score: { cp: 20 }, pv: ['c5', 'Nf3'] } };

  it('is the line while it is about the board', () => {
    expect(liveLine(line, 1, AFTER_E4)).toBe(line);
  });

  it("drops a line about another step, or another game's position at the same step", () => {
    expect(liveLine(line, 2, AFTER_E4_E5)).toBeUndefined();
    expect(liveLine(line, 1, START_FEN)).toBeUndefined();
    expect(liveLine(undefined, 1, AFTER_E4)).toBeUndefined();
  });
});

describe('liveBestMove', () => {
  it("reads the line's first move in the position it searched", () => {
    expect(liveBestMove({ ply: 1, fen: AFTER_E4, info: { pv: ['c5', 'Nf3'] } })).toBe('c7c5');
  });

  it('has none for a line without a PV, as in a mated position', () => {
    expect(liveBestMove({ ply: 0, fen: AFTER_E4, info: {}, done: true })).toBeUndefined();
  });
});

describe('tryBestLine', () => {
  const positions = gamePositions(judged.startFen, judged.moves);

  it('leaves the game before the move played, with the best move on the board', () => {
    // d4 exd4 in place of 2. Nf3, returning to the position after Nf3.
    expect(tryBestLine(judged, positions, { step: 3 })).toEqual({
      step: 3,
      line: { ply: 2, moves: ['d2d4', 'e5d4'], at: 1 },
    });
  });

  it('stays put on a move with no best line, and at the start', () => {
    for (const step of [0, 1, 2]) {
      const place = { step };
      expect(tryBestLine(judged, positions, place)).toBe(place);
    }
  });
});

describe('tryEngineLine', () => {
  const live = { ply: 1, fen: AFTER_E4, info: { pv: ['c5', 'Nf3', 'd6'] } };

  it('opens a side line from the game, also where it starts with the next move', () => {
    expect(tryEngineLine({ step: 1 }, live)).toEqual({
      step: 1,
      line: { ply: 1, moves: ['c7c5', 'g1f3', 'd7d6'], at: 1 },
    });
  });

  it('plays on from the middle of a side line and replaces the rest', () => {
    const place: Place = { step: 4, line: { ply: 0, moves: ['e2e4', 'e7e5', 'g1f3'], at: 1 } };
    expect(tryEngineLine(place, live)).toEqual({
      step: 4,
      line: { ply: 0, moves: ['e2e4', 'c7c5', 'g1f3', 'd7d6'], at: 2 },
    });
  });

  it('stops at the longest side line the server takes', () => {
    const lineOf = (length: number): Place => ({
      step: 0,
      line: { ply: 0, moves: Array.from({ length }, () => 'a2a3'), at: length },
    });
    const { line } = tryEngineLine(lineOf(MAX_LINE_PLIES - 1), live);
    expect(line).toMatchObject({ at: MAX_LINE_PLIES });
    expect(line!.moves).toHaveLength(MAX_LINE_PLIES);
    const full = lineOf(MAX_LINE_PLIES);
    expect(tryEngineLine(full, live)).toBe(full);
  });

  it('stays put on a line without moves', () => {
    const place = { step: 1 };
    expect(tryEngineLine(place, { ...live, info: {} })).toBe(place);
  });
});

describe('verdictTally', () => {
  it("counts the human's verdicts", () => {
    expect(verdictTally(judged)).toEqual({
      great: 0,
      best: 1,
      excellent: 0,
      inaccuracy: 1,
      mistake: 0,
      blunder: 0,
    });
    expect(verdictTally(blackFirst)).toEqual({
      great: 1,
      best: 0,
      excellent: 0,
      inaccuracy: 0,
      mistake: 1,
      blunder: 0,
    });
  });

  it('is absent for a game played without verdicts', () => {
    expect(verdictTally(unjudged)).toBeUndefined();
  });
});
