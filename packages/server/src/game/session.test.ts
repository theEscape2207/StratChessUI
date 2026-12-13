import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyUciMove,
  legalMoves,
  materialBalance,
  outcome,
  sanMoves,
  START_FEN,
  turn,
  type GameState,
  type NewGameRequest,
  type ServerMessage,
  MAX_TRANSCRIPT_LINE,
  TRANSCRIPT_LINES,
  type TranscriptLine,
} from '@stratchess-ui/shared';
import type { Timeouts } from '../uci/engine.ts';
import { fakeProfile } from '../uci/fake-profile.ts';
import { EngineSlots } from './engine-slots.ts';
import { GameSession, HINTS_PER_GAME } from './session.ts';
import { ANALYSIS } from './verdicts.ts';

const PROFILES = [
  'legal',
  'normal',
  'crash-on-go',
  'no-uciok',
  'chatty',
  'no-id-name',
  'ignore-stop',
].map((mode) => ({ ...fakeProfile(mode), id: mode }));
// The beginner opponent's profiles. `held` holds any search after 1.e4 until it is stopped; `losing`
// sees every position as lost, so it surrenders on every turn.
const LEVEL_PROFILES = {
  play: [],
  held: ['--hold=e2e4'],
  losing: ['--bias=1000'],
};
PROFILES.push(
  ...Object.entries(LEVEL_PROFILES).map(([id, args]) => ({
    ...fakeProfile('scored', {}, args),
    id,
    levels: true,
  })),
  { ...fakeProfile('scoreless'), id: 'scoreless', levels: true },
);
// The verdict profiles. Scored, so the start position is even and its best move the first legal
// one; each of these moves then loses so many centipawns. The held ones hold one of the two analysis
// searches, which differ in depth, of any position after 1.e4.
const LOSSES = { a2a3: 5, b2b3: 25, c2c3: 40, d2d3: 70, h2h4: 200 };
const LOSS_ARG = `--loss=${Object.entries(LOSSES)
  .map(([uci, cp]) => `${uci}:${cp}`)
  .join(',')}`;
const VERDICT_PROFILES = {
  judged: [LOSS_ARG],
  'held-position': [LOSS_ARG, '--hold=e2e4', '--hold-depth=10'],
  'held-reply': [LOSS_ARG, '--hold=e2e4', '--hold-depth=9'],
  // Every position is so much better for the side to move, so a score's sign shows its perspective.
  biased: ['--bias=40'],
  // The start position's second-best move loses 300 cp, so its best is the only good one.
  'only-move': [`--loss=${legalMoves(START_FEN)[1]!.uci}:300`],
  'only-move-no-multipv': [`--loss=${legalMoves(START_FEN)[1]!.uci}:300`, '--no-multipv'],
  // h2h4, outside the position search's two ranks, scores 20 cp above the best in its own search.
  outscoring: ['--loss=h2h4:-20'],
};
PROFILES.push(
  ...Object.entries(VERDICT_PROFILES).map(([id, args]) => ({
    ...fakeProfile('scored', {}, args),
    id,
    levels: true,
  })),
);
// A reduced-strength profile, with the verdict profiles' losses.
PROFILES.push({ ...fakeProfile('scored', {}, [LOSS_ARG]), id: 'fixed', elo: 1300 });
// A cold Node spawn of the fake can take well over 300 ms on a Windows CI runner.
const TIMEOUTS = { handshakeMs: 2000, readyMs: 1000, stopGraceMs: 300 };

let session: GameSession | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

/**
 * A session whose messages queue up until a test waits for them. `next` skips transcript
 * messages, which interleave with the rest at the batch interval; `nextAny` does not.
 */
function open(
  timeouts: Partial<Timeouts> = TIMEOUTS,
  slots = new EngineSlots(Number.MAX_SAFE_INTEGER),
  rng?: () => number,
) {
  const queue: ServerMessage[] = [];
  let wake = () => {};
  const logged: string[] = [];
  session = new GameSession({
    profiles: PROFILES,
    slots,
    refused: () => {},
    save: () => {},
    timeouts,
    analysisIdleMs: 60_000,
    log: (text) => logged.push(text),
    rng,
    send: (msg) => {
      queue.push(msg);
      wake();
    },
  });
  const take = async (match: (msg: ServerMessage) => boolean): Promise<ServerMessage> => {
    for (;;) {
      const index = queue.findIndex(match);
      if (index >= 0) return queue.splice(index, 1)[0]!;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  };
  const next = () => take((msg) => msg.type !== 'transcript');
  const nextAny = () => take(() => true);
  /** The next game state that has left the starting and thinking phases. */
  const settled = async (): Promise<GameState> => {
    for (;;) {
      const msg = await next();
      if (msg.type === 'error') throw new Error(`unexpected error: ${msg.reason}`);
      if (msg.type === 'game' && msg.game.phase !== 'starting' && msg.game.phase !== 'thinking')
        return msg.game;
    }
  };
  /** Every message up to and including the next settled game state. */
  const untilSettled = async (): Promise<ServerMessage[]> => {
    const messages: ServerMessage[] = [];
    for (;;) {
      const msg = await next();
      messages.push(msg);
      if (msg.type === 'game' && msg.game.phase !== 'starting' && msg.game.phase !== 'thinking')
        return messages;
    }
  };
  return { session, next, nextAny, take, settled, untilSettled, logged };
}

// The standard start but for its castling rights: the same moves, in a game with no opening.
const NO_OPENING = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1';
// The start position's best move for the scored fake, which the verdict profiles run, and its rank 2.
const BEST = legalMoves(START_FEN)[0]!.uci;
const SECOND = legalMoves(START_FEN)[1]!.uci;
const sent = (session: GameSession, command: string) =>
  session.takeTranscript()!.filter((l) => l.dir === 'sent' && l.text === command).length;
const searches = (messages: ServerMessage[]) => messages.filter((m) => m.type === 'search');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const game = (engineId: string, humanColor: NewGameRequest['humanColor']): NewGameRequest => ({
  engineId,
  humanColor,
  limit: { depth: 3 },
});

describe('GameSession', () => {
  it('plays a scripted game as white through to checkmate', async () => {
    const { session, next, settled } = open();
    void session.newGame(game('legal', 'white'));
    expect(await next()).toMatchObject({ type: 'game', game: { phase: 'starting' } });
    const started = await settled();
    expect(started.reason).toBeUndefined();
    expect(started).toMatchObject({ phase: 'human', humanColor: 'white' });

    // The fake answers its first legal move, which never defends f7.
    const replies: string[] = [];
    for (const move of ['e2e4', 'f1c4', 'd1h5']) {
      session.move(move);
      expect(await next()).toMatchObject({ game: { phase: 'thinking', lastMove: move } });
      const state = await settled();
      expect(state.phase).toBe('human');
      replies.push(state.lastMove!);
    }
    expect(replies).toEqual(['a7a5', 'a5a4', 'a4a3']);

    session.move('h5f7');
    expect(await settled()).toMatchObject({
      phase: 'over',
      result: 'white',
      termination: 'checkmate',
      lastMove: 'h5f7',
    });
  });

  it('draws by threefold repetition without a claim', async () => {
    const { session, settled } = open();
    void session.newGame(game('legal', 'black'));
    await settled();
    // The fake opens b1a3, then shuffles its rook between a1 and b1. Its first rook move loses
    // white's queenside castling, so the position after it is the first of the three.
    const moves = ['g8f6', 'f6g8', 'g8f6', 'f6g8', 'g8f6'];
    let state: GameState | undefined;
    for (const move of moves) {
      expect(state?.phase ?? 'human').toBe('human');
      session.move(move);
      state = await settled();
    }
    expect(state).toMatchObject({
      phase: 'over',
      result: 'draw',
      termination: 'threefold repetition',
      lastMove: 'a1b1',
    });
  });

  it('lets the engine open when the human plays black', async () => {
    const { session, next, settled } = open();
    void session.newGame(game('legal', 'black'));
    expect(await next()).toMatchObject({ game: { phase: 'starting', humanColor: 'black' } });
    expect(await next()).toMatchObject({ game: { phase: 'thinking' } });
    expect(await settled()).toMatchObject({ phase: 'human', lastMove: 'b1a3' });

    session.move('e7e5');
    expect(await next()).toMatchObject({ game: { phase: 'thinking', lastMove: 'e7e5' } });
    const state = await settled();
    expect(state).toMatchObject({ phase: 'human', lastMove: 'a1b1' });
    expect(state.fen.split(' ')[1]).toBe('b');
  });

  it('sends castling to the engine in standard UCI, whichever square the board used', async () => {
    const { session, next, settled } = open();
    void session.newGame(game('legal', 'white'));
    await settled();
    for (const move of ['e2e4', 'g1f3', 'f1c4']) {
      session.move(move);
      await settled();
    }
    // Chessground lets the king be dropped on its rook; StratChess rejects e1h1.
    session.move('e1h1');
    expect(await next()).toMatchObject({ game: { phase: 'thinking', lastMove: 'e1g1' } });
    const state = await settled();
    expect(state.phase).toBe('human');
    expect(state.fen).toMatch(/\/RNBQ1RK1 w kq /);
  });

  it('reports the moves in order, castling, en passant and promotion included', async () => {
    const { session, settled } = open();
    void session.newGame(game('legal', 'white'));
    await settled();
    // Against the fake's first legal moves: c7c5 lands beside the b5 pawn, which takes it en
    // passant, and the c-pawn then runs through to b8.
    const line = ['b2b4', 'b4b5', 'g1f3', 'e2e3', 'f1e2', 'b5c6', 'e1h1', 'c6c7', 'c7b8q'];
    let state: GameState | undefined;
    for (const move of line) {
      session.move(move);
      state = await settled();
    }
    expect(state!.moves).toEqual([
      ...['b2b4', 'a7a5', 'b4b5', 'a5a4', 'g1f3', 'a4a3', 'e2e3', 'b7b6', 'f1e2', 'c7c5'],
      ...['b5c6', 'b6b5', 'e1g1', 'b5b4', 'c6c7', 'b4b3', 'c7b8q', 'b3a2'],
    ]);
    expect(sanMoves(START_FEN, state!.moves)).toEqual([
      ...['b4', 'a5', 'b5', 'a4', 'Nf3', 'a3', 'e3', 'b6', 'Be2', 'c5'],
      ...['bxc6', 'b5', 'O-O', 'b4', 'c7', 'b3', 'cxb8=Q', 'bxa2'],
    ]);
  });

  it('refuses a move out of turn or against the rules', async () => {
    const { session, next, settled } = open();
    session.move('e2e4');
    expect(await next()).toEqual({ type: 'error', reason: 'no game in progress' });

    void session.newGame(game('legal', 'white'));
    await settled();
    session.move('e2e5');
    expect(await next()).toEqual({ type: 'error', reason: 'illegal move: e2e5' });
    session.move('e2e4');
    await next(); // thinking
    session.move('d2d4');
    expect(await next()).toEqual({ type: 'error', reason: 'not your turn' });
  });

  it('ends the game when the engine plays an illegal move', async () => {
    const { session, settled } = open();
    // Normal mode answers g8f6 to any move list, which is not a move for white.
    void session.newGame(game('normal', 'black'));
    expect(await settled()).toMatchObject({ lastMove: 'b1c3' });
    session.move('e7e5');
    expect(await settled()).toMatchObject({
      phase: 'over',
      reason: 'StratChess (fake) played an illegal move: g8f6',
    });
  });

  it('ends the game with a reason when the engine crashes', async () => {
    const { session, settled, logged } = open();
    void session.newGame(game('crash-on-go', 'black'));
    const state = await settled();
    expect(state.phase).toBe('over');
    expect(state.reason).toMatch(/^StratChess \(fake\) failed: engine exited \(code 3\)/);
    expect(logged.at(-1)).toContain('> go depth 3');
  });

  it("logs the engine's own id name when it starts", async () => {
    const { session, settled, logged } = open();
    void session.newGame(game('legal', 'white'));
    await settled();
    expect(logged).toEqual(['StratChess (fake): running StratChess']);
  });

  it("carries the engine's id name once the handshake is done, keeping the profile name", async () => {
    const { session, next, settled } = open();
    void session.newGame(game('legal', 'white'));
    const starting = await next();
    expect(starting).toMatchObject({ type: 'game', game: { phase: 'starting' } });
    expect((starting as { game: GameState }).game.engineIdName).toBeUndefined();
    const state = await settled();
    expect(state.engineIdName).toBe('StratChess');
    expect(state.engineName).toBe('StratChess (fake)');
  });

  it('has no id name to carry from an engine that sends none', async () => {
    const { session, settled, logged } = open();
    void session.newGame(game('no-id-name', 'white'));
    const state = await settled();
    expect(state.phase).toBe('human');
    expect(state.engineIdName).toBeUndefined();
    expect(logged).toEqual(['StratChess (fake): running an engine with no id name']);
  });

  it('ends the game with a reason when the engine does not start', async () => {
    const { session, settled } = open({ ...TIMEOUTS, handshakeMs: 300 });
    void session.newGame(game('no-uciok', 'white'));
    expect((await settled()).reason).toMatch(/failed: timed out .* waiting for uciok/);
  });

  it('refuses an engine the host does not offer', async () => {
    const { session, next } = open();
    void session.newGame(game('stockfish', 'white'));
    expect(await next()).toEqual({ type: 'error', reason: 'unknown engine: stockfish' });
  });

  it('replaces a game whose engine is still thinking', async () => {
    const { session, next, settled } = open();
    void session.newGame({ ...game('legal', 'black'), limit: { movetimeMs: 60_000 } });
    await next(); // starting
    expect(await next()).toMatchObject({ game: { phase: 'thinking' } });

    void session.newGame(game('legal', 'white'));
    expect(await next()).toMatchObject({ game: { phase: 'starting', humanColor: 'white' } });
    expect(await settled()).toMatchObject({ phase: 'human', humanColor: 'white' });
    session.move('e2e4');
    await next(); // thinking
    // Only the new game's engine answers; the replaced one was stopped with its game.
    expect(await settled()).toMatchObject({ humanColor: 'white', lastMove: 'a7a5' });
  });

  describe('search info', () => {
    it("reports the engine's search as white sees it, PV in SAN, when the engine is white", async () => {
      const { session, untilSettled } = open();
      void session.newGame(game('legal', 'black'));
      const messages = await untilSettled();
      const reports = searches(messages);
      expect(reports[0]).toEqual({
        type: 'search',
        fen: START_FEN,
        info: { depth: 1, seldepth: 1, score: { cp: 36 }, nodes: 20, nps: 20000, pv: ['e4'] },
      });
      // The final line, sent before the move it led to.
      expect(messages.at(-2)).toEqual({
        type: 'search',
        fen: START_FEN,
        info: {
          depth: 3,
          seldepth: 7,
          score: { cp: 29 },
          nodes: 798,
          nps: 798000,
          pv: ['d4', 'd5', 'Nf3'],
        },
      });
    });

    it("reports the engine's search as white sees it, PV in SAN, when the engine is black", async () => {
      const { session, settled, untilSettled } = open();
      void session.newGame(game('legal', 'white'));
      await settled();
      session.move('e2e4');
      const messages = await untilSettled();
      const fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
      expect(searches(messages)[0]).toEqual({
        type: 'search',
        fen,
        info: { depth: 1, seldepth: 1, score: { cp: -36 }, nodes: 20, nps: 20000, pv: ['a5'] },
      });
      expect(messages.at(-2)).toEqual({
        type: 'search',
        fen,
        info: {
          depth: 3,
          seldepth: 7,
          score: { cp: -29 },
          nodes: 798,
          nps: 798000,
          pv: ['a5', 'Na3', 'a4'],
        },
      });
    });

    it('forwards nothing from a search a new game cancelled', async () => {
      const { session, next, untilSettled } = open();
      // A move-time search: the fake reports its iterations at once, then sleeps until stopped.
      void session.newGame({ ...game('legal', 'black'), limit: { movetimeMs: 60_000 } });
      let msg: ServerMessage;
      do msg = await next();
      while (msg.type !== 'search');

      void session.newGame(game('legal', 'white'));
      const messages = await untilSettled();
      expect(messages[0]).toMatchObject({ game: { phase: 'starting', humanColor: 'white' } });
      expect(searches(messages)).toEqual([]);
      expect(session.search).toBeUndefined();
    });
  });

  describe('from a FEN', () => {
    // A lone white pawn; e3 is no en passant square any black pawn could use.
    const ENDING = '4k3/8/8/8/4P3/8/8/4K3 b - e3 0 40';

    it('plays on from the position, the engine moving first when it is to move', async () => {
      const { session, next, settled } = open();
      void session.newGame({
        ...game('legal', 'white'),
        fen: `  ${ENDING}
`,
      });
      expect(await next()).toMatchObject({
        game: { phase: 'starting', startFen: '4k3/8/8/8/4P3/8/8/4K3 b - - 0 40' },
      });
      const started = await settled();
      expect(started).toMatchObject({ phase: 'human', moves: [started.lastMove] });
      expect(started.lastMove).toMatch(/^e8/);

      // The fake replays the start FEN and the moves; from the standard position, e4e5 is illegal.
      session.move('e4e5');
      const state = await settled();
      expect(state.phase).toBe('human');
      expect(state.moves).toHaveLength(3);
      expect(state.fen).toMatch(/ w - - \d+ 42$/);
    });

    it('sends the engine the FEN normalised, never as typed', async () => {
      // The fake that crashes on go leaves its transcript, position command included, in the log.
      const { session, settled, logged } = open();
      void session.newGame({ ...game('crash-on-go', 'white'), fen: ENDING });
      expect((await settled()).phase).toBe('over');
      expect(logged.at(-1)).toContain('> position fen 4k3/8/8/8/4P3/8/8/4K3 b - - 0 40');
    });

    it('refuses an invalid FEN with a reason and keeps the current game', async () => {
      const { session, next, settled } = open();
      void session.newGame(game('legal', 'white'));
      await settled();
      for (const [fen, reason] of [
        ['not/a/fen', 'invalid FEN: the board part is malformed'],
        ['4k3/8/8/8/8/8/8/8 w - - 0 1', 'illegal position: each side needs exactly one king'],
        ['4k3/8/8/8/8/8/8/4RK2 w - - 0 1', 'illegal position: the side not to move is in check'],
        ['', 'invalid FEN: empty'],
      ]) {
        void session.newGame({ ...game('legal', 'black'), fen });
        expect(await next()).toEqual({ type: 'error', reason });
      }
      session.move('e2e4');
      expect(await settled()).toMatchObject({ humanColor: 'white', lastMove: 'a7a5' });
    });

    it('ends a game that is already decided at once, without starting the engine', async () => {
      // An engine that never completes its handshake would end the game with a failure instead.
      const { session, next, logged } = open();
      for (const [fen, ended] of [
        ['R5k1/5ppp/8/8/8/8/8/6K1 b - - 0 30', { result: 'white', termination: 'checkmate' }],
        ['7k/5Q2/6K1/8/8/8/8/8 b - - 0 60', { result: 'draw', termination: 'stalemate' }],
        ['8/8/8/4k3/8/8/4K3/R7 w - - 100 80', { result: 'draw', termination: 'fifty-move rule' }],
      ] as const) {
        void session.newGame({ ...game('no-uciok', 'white'), fen });
        expect(await next()).toMatchObject({ game: { phase: 'starting' } });
        expect(await next()).toMatchObject({ game: { phase: 'over', ...ended } });
      }
      expect(logged).toEqual([]);
    });
  });

  describe('resign', () => {
    it.each([
      ['white', 'black'],
      ['black', 'white'],
    ] as const)('as %s gives %s the game, on the position it stood at', async (human, winner) => {
      const { session, settled } = open();
      void session.newGame(game('legal', human));
      const before = await settled();
      session.resign();
      expect(await settled()).toMatchObject({
        phase: 'over',
        result: winner,
        termination: 'resignation',
        fen: before.fen,
        moves: before.moves,
      });
    });

    it('frees the engine slot', async () => {
      const slots = new EngineSlots(1);
      const { session, settled } = open(TIMEOUTS, slots);
      void session.newGame(game('legal', 'white'));
      await settled();
      expect(slots.take()).toBe(false);
      session.resign();
      await settled();
      await vi.waitFor(() => expect(slots.take()).toBe(true));
      slots.free();
    });

    it('cancels a search, whose reply never lands', async () => {
      const { session, take, settled } = open();
      void session.newGame({ ...game('legal', 'white'), limit: { movetimeMs: 60_000 } });
      await settled();
      session.move('e2e4');
      await take((msg) => msg.type === 'search');

      session.resign();
      expect(await settled()).toMatchObject({
        phase: 'over',
        result: 'black',
        termination: 'resignation',
        moves: ['e2e4'],
      });
      await sleep(100);
      expect(session.state).toMatchObject({ termination: 'resignation', moves: ['e2e4'] });
    });

    it('keeps its result when the engine ignores stop and has to be killed', async () => {
      const { session, take, settled } = open({ ...TIMEOUTS, stopGraceMs: 50 });
      void session.newGame({ ...game('ignore-stop', 'white'), limit: { movetimeMs: 100 } });
      await settled();
      session.move('e2e4');
      // Before this, the search has not reached the engine, and a resignation cancels it unsent.
      await take((msg) => msg.type === 'search');
      session.resign();
      await settled();
      const lastSearch = session.search;
      await sleep(400);
      // The search answers nothing until the kill, so its throttled last line is still due.
      expect(session.search).toBe(lastSearch);
      expect(session.state).toMatchObject({ result: 'black', termination: 'resignation' });
      expect(session.state?.reason).toBeUndefined();
    });

    it('is refused while the engine starts, as the game would then carry on', async () => {
      const { session, take, settled } = open();
      void session.newGame(game('legal', 'white'));
      session.resign();
      expect(await take((msg) => msg.type === 'error')).toMatchObject({
        reason: 'the game has not started',
      });
      expect(await settled()).toMatchObject({ phase: 'human' });
    });

    it('is refused with no game, and once the game is over', async () => {
      const { session, next, settled } = open();
      session.resign();
      expect(await next()).toEqual({ type: 'error', reason: 'no game in progress' });
      void session.newGame(game('legal', 'white'));
      await settled();
      session.resign();
      await settled();
      session.resign();
      expect(await next()).toEqual({ type: 'error', reason: 'the game is over' });
    });
  });

  describe('takeback', () => {
    it('returns to the start of the game, with no last move and no search to resend', async () => {
      const { session, settled } = open();
      void session.newGame(game('legal', 'white'));
      await settled();
      session.move('e2e4');
      expect(await settled()).toMatchObject({ moves: ['e2e4', 'a7a5'], lastMove: 'a7a5' });
      expect(session.search).toBeDefined();

      session.takeBack();
      const state = await settled();
      expect(state).toMatchObject({ phase: 'human', fen: START_FEN, moves: [] });
      expect(state.lastMove).toBeUndefined();
      expect(session.search).toBeUndefined();
    });

    it('returns to the turn before, from which the game plays on', async () => {
      const { session, settled } = open();
      void session.newGame(game('legal', 'white'));
      await settled();
      session.move('e2e4');
      const afterFirst = await settled();
      session.move('d2d4');
      await settled();

      session.takeBack();
      expect(await settled()).toEqual(afterFirst);
      session.move('g1f3');
      expect(await settled()).toMatchObject({
        phase: 'human',
        moves: ['e2e4', 'a7a5', 'g1f3', 'a5a4'],
      });
    });

    it('stops at the opening move of an engine that moved first', async () => {
      const { session, next, settled } = open();
      void session.newGame(game('legal', 'black'));
      const opened = await settled();
      expect(opened.moves).toHaveLength(1);
      session.takeBack();
      expect(await next()).toEqual({ type: 'error', reason: 'nothing to take back' });
      expect(session.state).toEqual(opened);

      session.move('e7e5');
      await settled();
      session.takeBack();
      expect(await settled()).toEqual(opened);
    });

    it('returns to a start FEN, refused there whichever side it has to move', async () => {
      const fen = '4k3/8/8/8/4P3/8/8/4K3 b - - 0 40';
      const { session, next, settled } = open();
      void session.newGame({ ...game('legal', 'black'), fen });
      const humanFirst = await settled();
      expect(humanFirst).toMatchObject({ fen, moves: [] });
      session.takeBack();
      expect(await next()).toEqual({ type: 'error', reason: 'nothing to take back' });

      session.move('e8d8');
      await settled();
      session.takeBack();
      expect(await settled()).toEqual(humanFirst);

      void session.newGame({ ...game('legal', 'white'), fen });
      const engineFirst = await settled();
      expect(engineFirst.moves).toHaveLength(1);
      session.takeBack();
      expect(await next()).toEqual({ type: 'error', reason: 'nothing to take back' });
    });

    it('forgets the positions it removes, which no longer count towards a repetition', async () => {
      const { session, settled } = open();
      void session.newGame(game('legal', 'black'));
      await settled();
      // Were they still counted, the third of these would end the game by threefold repetition.
      for (let i = 0; i < 3; i++) {
        session.move('g8f6');
        expect((await settled()).phase).toBe('human');
        session.takeBack();
        await settled();
      }
      expect(session.state?.moves).toEqual(['b1a3']);
    });

    it('rewinds a held game without starting its engine, which the next move restarts', async () => {
      const { session, settled, logged } = open();
      void session.newGame(game('legal', 'white'));
      await settled();
      session.move('e2e4');
      await settled();
      expect(session.stopEngineWhenIdle()).toBe(true);
      const running = () => logged.filter((line) => line.includes('running')).length;
      expect(running()).toBe(1);

      session.takeBack();
      expect(await settled()).toMatchObject({ phase: 'human', moves: [] });
      expect(running()).toBe(1);

      session.move('d2d4');
      expect(await settled()).toMatchObject({ phase: 'human', moves: ['d2d4', 'a7a5'] });
      expect(running()).toBe(2);
    });

    it('is refused with no game, and with the game unchanged once it is over', async () => {
      const { session, next, settled } = open();
      session.takeBack();
      expect(await next()).toEqual({ type: 'error', reason: 'no game in progress' });

      void session.newGame(game('legal', 'white'));
      await settled();
      for (const move of ['e2e4', 'f1c4', 'd1h5']) {
        session.move(move);
        await settled();
      }
      session.move('h5f7');
      const over = await settled();
      expect(over.phase).toBe('over');
      session.takeBack();
      expect(await next()).toEqual({ type: 'error', reason: 'the game is over' });
      expect(session.state).toEqual(over);
    });

    describe('during a search', () => {
      const LONG_MOVETIME = { movetimeMs: 60_000 };
      // Black to move, so an engine playing white searches at once and a human playing black moves.
      const BLACK_TO_MOVE = '4k3/8/8/8/4P3/8/8/4K3 b - - 0 40';

      /** Plays a move and waits for the engine's first search line, so the search is under way. */
      async function searchAfter(
        { session, next }: Pick<ReturnType<typeof open>, 'session' | 'next'>,
        uci: string,
      ) {
        session.move(uci);
        while ((await next()).type !== 'search');
      }

      it('takes back the human move alone, and the cancelled bestmove is never played', async () => {
        const opened = open();
        const { session, settled } = opened;
        void session.newGame({ ...game('legal', 'white'), limit: LONG_MOVETIME });
        await settled();
        await searchAfter(opened, 'e2e4');

        session.takeBack();
        const state = await settled();
        expect(state).toMatchObject({ phase: 'human', fen: START_FEN, moves: [] });
        expect(state.lastMove).toBeUndefined();
        expect(session.search).toBeUndefined();

        await vi.waitFor(() =>
          expect(session.takeTranscript()?.map((l) => l.text)).toContainEqual(
            expect.stringMatching(/^bestmove/),
          ),
        );
        expect(session.state).toEqual(state);
      });

      it('cancels a search the engine has not begun', async () => {
        const { session, settled } = open();
        void session.newGame(game('legal', 'white'));
        await settled();
        session.move('e2e4');
        session.takeBack();
        const state = await settled();
        expect(state.moves).toEqual([]);
        await sleep(100);
        expect(session.state).toEqual(state);
      });

      it('searches a move replayed straight after, for that move alone', async () => {
        const opened = open();
        const { session, settled } = opened;
        void session.newGame({ ...game('legal', 'white'), limit: { movetimeMs: 500 } });
        await settled();
        await searchAfter(opened, 'e2e4');
        session.takeBack();
        session.move('d2d4');
        expect(await settled()).toMatchObject({ moves: [] });
        expect(await settled()).toMatchObject({ phase: 'human', moves: ['d2d4', 'a7a5'] });
      });

      it('keeps the opening move of an engine that moved first', async () => {
        const opened = open();
        const { session, settled } = opened;
        void session.newGame({ ...game('legal', 'black'), limit: { movetimeMs: 500 } });
        const first = await settled();
        await searchAfter(opened, 'e7e5');
        session.takeBack();
        expect(await settled()).toEqual(first);
      });

      it('is refused before the human has moved, and the engine still replies', async () => {
        const { session, next, settled } = open();
        void session.newGame({
          ...game('legal', 'white'),
          fen: BLACK_TO_MOVE,
          limit: { movetimeMs: 200 },
        });
        expect(await next()).toMatchObject({ type: 'game', game: { phase: 'starting' } });
        expect(await next()).toMatchObject({ type: 'game', game: { phase: 'thinking' } });
        session.takeBack();
        expect(await next()).toEqual({ type: 'error', reason: 'nothing to take back' });
        expect((await settled()).moves).toHaveLength(1);
      });

      describe('while a held game restarts its engine', () => {
        const running = (logged: string[]) => logged.filter((l) => l.includes('running')).length;

        /** Waits until only the slot-holding engines still running would keep this false. */
        const expectSlotFree = (slots: EngineSlots) =>
          vi.waitFor(() => {
            expect(slots.take()).toBe(true);
            slots.free();
          });

        /** Plays the moves, each with its reply, then holds the game, its engine gone. */
        async function held(moves: string[], slots?: EngineSlots) {
          const opened = open(TIMEOUTS, slots);
          void opened.session.newGame(game('legal', 'white'));
          let before = await opened.settled();
          for (const move of moves) {
            opened.session.move(move);
            before = await opened.settled();
          }
          expect(opened.session.stopEngineWhenIdle()).toBe(true);
          return { ...opened, before };
        }

        it('does not search, which would play the engine move for the human', async () => {
          const { session, settled, logged, before } = await held(['e2e4']);
          session.move('d2d4');
          session.takeBack();
          expect(await settled()).toMatchObject({ phase: 'human', moves: before.moves });
          await vi.waitFor(() => expect(running(logged)).toBe(2));
          await sleep(100);
          expect(session.state).toMatchObject({ phase: 'human', moves: before.moves });
        });

        it('does not search once the human resigns, and stops the engine', async () => {
          const { session, settled, logged } = await held(['e2e4']);
          session.move('d2d4');
          session.resign();
          expect(await settled()).toMatchObject({ phase: 'over', termination: 'resignation' });
          await vi.waitFor(() => expect(running(logged)).toBe(2));
          await sleep(100);
          expect(session.state).toMatchObject({
            termination: 'resignation',
            moves: ['e2e4', 'a7a5', 'd2d4'],
          });
        });

        it('shares the restart with a replayed move', async () => {
          // One slot: the replayed move must not ask for another.
          const slots = new EngineSlots(1);
          const { session, settled, logged, before } = await held(['e2e4'], slots);
          await expectSlotFree(slots);
          session.move('d2d4');
          session.takeBack();
          session.move('g1f3');
          expect(await settled()).toMatchObject({ moves: before.moves });
          expect(await settled()).toMatchObject({
            phase: 'human',
            moves: [...before.moves, 'g1f3', 'a5a4'],
          });
          expect(running(logged)).toBe(2);
        });

        it('stops the engine once started if nobody is connected any more', async () => {
          const slots = new EngineSlots(1);
          const { session, settled, logged } = await held(['e2e4'], slots);
          await expectSlotFree(slots);
          session.move('d2d4');
          session.takeBack();
          await settled();
          expect(session.stopEngineWhenIdle()).toBe(false);
          await vi.waitFor(() => expect(running(logged)).toBe(2));
          await expectSlotFree(slots);
        });

        it('stops the engine once started if a replayed move ended the game', async () => {
          const slots = new EngineSlots(1);
          const { session, settled, logged } = await held(['e2e4', 'f1c4', 'd1h5'], slots);
          await expectSlotFree(slots);
          session.move('g1f3');
          session.takeBack();
          session.move('h5f7');
          await settled();
          expect(await settled()).toMatchObject({ phase: 'over', termination: 'checkmate' });
          await vi.waitFor(() => expect(running(logged)).toBe(2));
          await expectSlotFree(slots);
        });
      });

      describe('with an engine that ignores stop', () => {
        const SHORT_MAX_SEARCH = { ...TIMEOUTS, maxSearchMs: 300 };

        it('drops a search line still pending from the cancelled search', async () => {
          const opened = open(SHORT_MAX_SEARCH);
          const { session, settled } = opened;
          // No `bestmove` cancels the throttle, whose timer goes on to send what it holds.
          void session.newGame({ ...game('ignore-stop', 'black'), fen: BLACK_TO_MOVE });
          await settled();
          await searchAfter(opened, 'e8d8');
          await sleep(30); // the rest of the burst reaches the throttle, within its first interval
          session.takeBack();
          await settled();
          await sleep(200);
          expect(session.search).toBeUndefined();
        });

        it('ends the game as failed, even with a move replayed meanwhile', async () => {
          const opened = open(SHORT_MAX_SEARCH);
          const { session, settled } = opened;
          void session.newGame({ ...game('ignore-stop', 'black'), fen: BLACK_TO_MOVE });
          await settled();
          await searchAfter(opened, 'e8d8');
          session.takeBack();
          await settled();
          session.move('e8f8');
          expect(await settled()).toMatchObject({
            phase: 'over',
            moves: ['e8f8'],
            reason: expect.stringMatching(/failed: timed out .* bestmove/),
          });
        });
      });
    });
  });

  describe('transcript', () => {
    /** The lines streamed up to the next state the human can move in, which must follow them. */
    async function linesUntilHumanMove(nextAny: () => Promise<ServerMessage>) {
      const lines: TranscriptLine[] = [];
      for (;;) {
        const msg = await nextAny();
        if (msg.type === 'error') throw new Error(`unexpected error: ${msg.reason}`);
        if (msg.type === 'transcript') lines.push(...msg.lines);
        if (msg.type === 'game' && msg.game.phase === 'human') return lines;
      }
    }

    /** Where each expected line first appears, after the one before it. */
    function positions(lines: TranscriptLine[], expected: [TranscriptLine['dir'], string][]) {
      let from = 0;
      return expected.map(([dir, prefix]) => {
        const index = lines.findIndex(
          (line, i) => i >= from && line.dir === dir && line.text.startsWith(prefix),
        );
        if (index >= 0) from = index + 1;
        return index;
      });
    }

    it('streams the lines sent and received in order, before the state they led to', async () => {
      const { session, nextAny } = open();
      void session.newGame(game('legal', 'black'));
      expect(await nextAny()).toEqual({ type: 'transcript', lines: [], reset: true });
      const lines = await linesUntilHumanMove(nextAny);
      const found = positions(lines, [
        ['sent', 'uci'],
        ['received', 'id name StratChess'],
        ['received', 'uciok'],
        ['sent', `position fen ${START_FEN}`],
        ['received', 'readyok'],
        ['sent', 'go depth 3'],
        ['received', 'info depth 1'],
        ['received', 'bestmove b1a3'],
      ]);
      expect(found).not.toContain(-1);
      expect(lines[0]).toEqual({ dir: 'sent', text: 'uci' });
    });

    it('starts over for a new game, with nothing from the old engine after', async () => {
      const { session, nextAny } = open();
      void session.newGame(game('legal', 'black'));
      await linesUntilHumanMove(nextAny);
      void session.newGame(game('legal', 'black'));
      for (;;) {
        const msg = await nextAny();
        if (msg.type === 'transcript' && msg.reset) break;
      }
      const lines = await linesUntilHumanMove(nextAny);
      expect(lines[0]).toEqual({ dir: 'sent', text: 'uci' });
      expect(lines.filter((line) => line.text === 'uci')).toHaveLength(1);
      // The old engine's `quit` is logged as the new one starts; wait out its batch, then move.
      await new Promise((resolve) => setTimeout(resolve, 300));
      session.move('e7e5');
      lines.push(...(await linesUntilHumanMove(nextAny)));
      expect(lines.some((line) => line.text === 'quit')).toBe(false);
    });

    it('keeps the newest lines, each cut to the bound, for a browser that reattaches', async () => {
      const { session, settled } = open();
      void session.newGame(game('chatty', 'white'));
      await settled();
      const lines = session.takeTranscript()!;
      expect(lines).toHaveLength(TRANSCRIPT_LINES);
      expect(lines.some((line) => line.text === 'uci')).toBe(false);
      const long = lines.find((line) => line.text.startsWith('info string xx'))!;
      expect(long.text).toHaveLength(MAX_TRANSCRIPT_LINE);
      expect(long.text.endsWith('…')).toBe(true);
    });
  });
  describe('levels', () => {
    /** Dice that never err: no blindness, no mistake, the last of the moves equal to the best. */
    const steady = () => 0.99;
    const level = (engineId: string, humanColor: NewGameRequest['humanColor'], fen?: string) =>
      ({ engineId, humanColor, level: 5, fen }) as NewGameRequest;
    // Black, the engine, to move: its knight takes a loose queen, or its queen mates on g2.
    const LOOSE_QUEEN = '4k3/pp6/5n2/3Q4/8/8/PP6/4K3 b - - 0 1';
    const MATE_IN_ONE = '8/8/8/8/8/5k2/4q3/7K b - - 0 1';
    const replied = (first: string) => ({ phase: 'human', moves: [first, expect.any(String)] });

    it('refuses a level on a profile that does not play levels', async () => {
      const { session, next } = open();
      void session.newGame(level('legal', 'white'));
      expect(await next()).toEqual({
        type: 'error',
        reason: 'StratChess (fake) does not play levels',
      });
      expect(session.state).toBeUndefined();
    });

    it('ranks the moves and takes a loose queen, reporting no search lines', async () => {
      const { session, untilSettled } = open(TIMEOUTS, undefined, steady);
      void session.newGame(level('play', 'white', LOOSE_QUEEN));
      const messages = await untilSettled();
      expect(messages.at(-1)).toMatchObject({
        type: 'game',
        game: { phase: 'human', level: 5, lastMove: 'f6d5' },
      });
      expect('limit' in session.state!).toBe(false);
      expect(searches(messages)).toEqual([]);
      expect(session.search).toBeUndefined();
    });

    describe('eval', () => {
      // The engine, white, to move: its knight takes a loose queen.
      const LOOSE_BLACK_QUEEN = '4k3/pp6/8/8/3q4/5N2/PP6/4K3 w - - 0 1';

      it("is the played move's score from white's side, the engine playing black", async () => {
        const { session, next, settled } = open(TIMEOUTS, undefined, steady);
        void session.newGame(level('play', 'white', LOOSE_QUEEN));
        // The scored fake counts a knight as 300.
        expect(await settled()).toMatchObject({ lastMove: 'f6d5', eval: { cp: -300 } });
        session.move('e1e2');
        // It holds through the human's turn until the engine's next move.
        expect(await next()).toMatchObject({ game: { phase: 'thinking', eval: { cp: -300 } } });
        expect((await settled()).eval).toEqual({ cp: -300 });
      });

      it("is the played move's score from white's side, the engine playing white", async () => {
        const { session, settled } = open(TIMEOUTS, undefined, steady);
        void session.newGame(level('play', 'black', LOOSE_BLACK_QUEEN));
        expect(await settled()).toMatchObject({ lastMove: 'f3d4', eval: { cp: 300 } });
      });

      it('is cleared by a takeback', async () => {
        const { session, settled } = open(TIMEOUTS, undefined, steady);
        void session.newGame(level('play', 'white', LOOSE_QUEEN));
        await settled();
        session.move('e1e2');
        expect((await settled()).eval).toBeDefined();
        session.takeBack();
        const back = await settled();
        expect(back.moves).toEqual(['f6d5']);
        expect(back.eval).toBeUndefined();
      });

      it('is never set in a limit game', async () => {
        const { session, settled } = open();
        void session.newGame(game('judged', 'black'));
        expect((await settled()).moves).toHaveLength(1);
        expect(session.state!.eval).toBeUndefined();
      });
    });

    it('mates in one from the rules, never sending the mated position', async () => {
      const { session, settled } = open(TIMEOUTS, undefined, steady);
      void session.newGame(level('play', 'white', MATE_IN_ONE));
      expect(await settled()).toMatchObject({
        phase: 'over',
        result: 'black',
        termination: 'checkmate',
        lastMove: 'e2g2',
      });
    });

    it('keeps its child searches out of the transcript', async () => {
      const { session, settled } = open(TIMEOUTS, undefined, steady);
      void session.newGame(level('play', 'white', LOOSE_QUEEN));
      await settled();
      const lines = session.takeTranscript()!.map((line) => line.text);
      expect(lines).toContain('uciok');
      expect(lines.filter((text) => /^(position|go|bestmove)/.test(text))).toEqual([]);
    });

    it('ends the game as a failure when a search reports no score', async () => {
      const { session, settled } = open(TIMEOUTS, undefined, steady);
      void session.newGame(level('scoreless', 'white', LOOSE_QUEEN));
      expect(await settled()).toMatchObject({
        phase: 'over',
        reason: expect.stringMatching(/^StratChess \(fake\) failed: no score for /),
      });
    });

    it('resigns after 40 turns in a row surrendering at level 1', async () => {
      let seed = 1;
      const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      const { session, settled } = open(TIMEOUTS, undefined, random);
      void session.newGame({ engineId: 'losing', humanColor: 'white', level: 1 });
      let state = await settled();
      for (let turn = 1; turn <= 40; turn++) {
        expect(state.phase).toBe('human');
        session.move(steadyHumanMove(state));
        state = await settled();
      }
      expect(state).toMatchObject({ phase: 'over', result: 'white', termination: 'resignation' });
      expect(state.moves).toHaveLength(79);
    }, 30_000);

    it('stops a held game once the turn is played, restarting it for the next', async () => {
      const { session, settled, logged } = open(TIMEOUTS, undefined, steady);
      void session.newGame(level('play', 'white'));
      await settled();
      session.move('d2d4');
      expect(session.stopEngineWhenIdle()).toBe(false);
      expect(await settled()).toMatchObject(replied('d2d4'));
      const running = () => logged.filter((line) => line.includes('running')).length;
      expect(running()).toBe(1);

      session.move('c2c4');
      await settled();
      expect(session.state!.moves).toHaveLength(4);
      expect(running()).toBe(2);
    });

    describe('during the ranking', () => {
      it('takes back a move the moment it is made, and plays on', async () => {
        const { session, settled } = open(TIMEOUTS, undefined, steady);
        void session.newGame(level('held', 'white'));
        await settled();
        session.move('e2e4');
        session.takeBack();
        expect(await settled()).toMatchObject({ phase: 'human', moves: [] });
        session.move('d2d4');
        expect(await settled()).toMatchObject(replied('d2d4'));
      });

      it('takes back a move while a child search runs, stopping it, and plays on', async () => {
        const { session, next, settled } = open(TIMEOUTS, undefined, steady);
        void session.newGame(level('held', 'white'));
        await settled();
        session.move('e2e4');
        expect(await next()).toMatchObject({ game: { phase: 'thinking' } });
        await sleep(100);
        // What a browser reattaching now is sent: no search line, and no child search.
        expect(session.search).toBeUndefined();
        const lines = session.takeTranscript()!.map((line) => line.text);
        expect(lines.filter((text) => /^(position|go)/.test(text))).toEqual([]);
        session.takeBack();
        expect(await settled()).toMatchObject({ phase: 'human', moves: [] });
        // A held search still running would hold every search queued behind it.
        session.move('d2d4');
        expect(await settled()).toMatchObject(replied('d2d4'));
      });

      it('plays nothing once the move is taken back before its choice is played', async () => {
        let taken = false;
        const { session, settled } = open(TIMEOUTS, undefined, () => {
          if (!taken) session.takeBack();
          taken = true;
          return 0.99;
        });
        void session.newGame(level('play', 'white'));
        await settled();
        session.move('e2e4');
        expect(await settled()).toMatchObject({ phase: 'human', moves: [] });
        await sleep(100);
        expect(session.state).toMatchObject({ phase: 'human', moves: [] });
      });

      it('plays nothing after the human resigns', async () => {
        const { session, next, settled } = open(TIMEOUTS, undefined, steady);
        void session.newGame(level('held', 'white'));
        await settled();
        session.move('e2e4');
        expect(await next()).toMatchObject({ game: { phase: 'thinking' } });
        await sleep(100);
        session.resign();
        const over = await settled();
        expect(over).toMatchObject({ phase: 'over', result: 'black', moves: ['e2e4'] });
        await sleep(100);
        expect(session.state).toEqual(over);
      });
    });
  });

  describe('verdicts', () => {
    const analysed = (engineId: string, fen?: string): NewGameRequest => ({
      ...game(engineId, 'white'),
      analysis: true,
      fen,
    });
    const lines = (session: GameSession) => session.takeTranscript()!.map((line) => line.text);
    /** Waits until the engine has answered this many searches, the last of which is then in. */
    const answered = (session: GameSession, searches: number) =>
      vi.waitFor(() =>
        expect(lines(session).filter((text) => text.startsWith('bestmove'))).toHaveLength(searches),
      );
    /** Waits until this many searches to the depth have reached the engine. */
    const searching = (session: GameSession, depth: number, searches: number) =>
      vi.waitFor(() => expect(sent(session, `go depth ${depth}`)).toBe(searches));

    it('gives none, and searches nothing of its own, unless the game asks for them', async () => {
      const { session, settled } = open();
      void session.newGame(game('judged', 'white'));
      await settled();
      session.move('h2h4');
      const state = await settled();
      expect(state.moves).toHaveLength(2);
      expect('analysis' in state || 'verdicts' in state || 'feedback' in state).toBe(false);
      expect(lines(session).filter((text) => /^go depth (9|10)$/.test(text))).toEqual([]);
    });

    it.each([
      [BEST, 'best'],
      ['a2a3', 'excellent'],
      ['b2b3', null],
      ['c2c3', 'inaccuracy'],
      ['d2d3', 'mistake'],
      ['h2h4', 'blunder'],
    ])('judges %s as %s, searching the reply to any move but the best', async (move, verdict) => {
      const { session, settled } = open();
      void session.newGame(analysed('judged', NO_OPENING));
      expect(await settled()).toMatchObject({ analysis: true, verdicts: [] });
      session.move(move);
      expect((await settled()).verdicts).toEqual([verdict, null]);
      expect(sent(session, 'go depth 9')).toBe(move === BEST ? 0 : 1);
    });

    describe('from the standard start', () => {
      it.each([
        [BEST, null],
        ['a2a3', null],
        ['b2b3', null],
        ['c2c3', 'inaccuracy'],
        ['h2h4', 'blunder'],
      ])('judges %s in the opening as %s: faults only', async (move, verdict) => {
        const { session, settled } = open();
        void session.newGame(analysed('judged'));
        await settled();
        session.move(move);
        expect((await settled()).verdicts).toEqual([verdict, null]);
      });

      it.each(['white', 'black'] as const)(
        "praises the best move again once %s's opening moves are played",
        async (humanColor) => {
          const { session, settled } = open();
          void session.newGame({ ...analysed('judged'), humanColor });
          let state = await settled();
          for (let own = 0; own <= ANALYSIS.openingMoves; own++) {
            session.move(legalMoves(state.fen)[0]!.uci);
            state = await settled();
          }
          expect(state.phase).toBe('human');
          const ownVerdicts = state.verdicts!.filter(
            (_, ply) => (ply % 2 === 0) === (humanColor === 'white'),
          );
          expect(ownVerdicts).toEqual([...Array(ANALYSIS.openingMoves).fill(null), 'best']);
        },
      );
    });

    describe('great', () => {
      const multiPvSent = (session: GameSession) =>
        lines(session).filter((text) => text.startsWith('setoption name MultiPV'));

      it('praises the only good move, from the position search alone', async () => {
        const { session, settled } = open();
        void session.newGame(analysed('only-move', NO_OPENING));
        await settled();
        session.move(BEST);
        expect((await settled()).verdicts).toEqual(['great', null]);
        expect(sent(session, 'go depth 9')).toBe(0);
      });

      it('judges the second-best move by its rank in the same search, not a reply search', async () => {
        const { session, settled } = open();
        void session.newGame(analysed('only-move', NO_OPENING));
        await settled();
        session.move(SECOND);
        const state = await settled();
        expect(state.verdicts).toEqual(['blunder', null]);
        expect(state.feedback![0]).toMatchObject({ score: { cp: -300 } });
        expect(sent(session, 'go depth 9')).toBe(0);
      });

      it("ranks two lines for the position search and one for the opponent's", async () => {
        const { session, settled } = open();
        void session.newGame(analysed('only-move', NO_OPENING));
        await settled();
        session.move(BEST);
        await settled();
        await answered(session, 3);
        const ranked = lines(session).filter((text) => /^(setoption name MultiPV|go )/.test(text));
        expect(ranked).toEqual([
          'setoption name MultiPV value 2',
          'go depth 10',
          'setoption name MultiPV value 1',
          'go depth 3',
          'setoption name MultiPV value 2',
          'go depth 10',
        ]);
      });

      it('gives none, and asks for no ranks, from an engine without MultiPV', async () => {
        const { session, settled } = open();
        void session.newGame(analysed('only-move-no-multipv', NO_OPENING));
        await settled();
        session.move(BEST);
        expect((await settled()).verdicts).toEqual(['best', null]);
        expect(multiPvSent(session)).toEqual([]);
      });

      it('ranks one line for a hint in a game that asked for no verdicts', async () => {
        const { session, settled } = open();
        void session.newGame({ ...game('only-move', 'white'), fen: NO_OPENING });
        await settled();
        session.hint();
        expect((await settled()).hint).toBeDefined();
        expect(multiPvSent(session)).toEqual(['setoption name MultiPV value 1']);
      });

      it('gives none to a forced move, which has no second-best', async () => {
        // The king's only move takes the rook; the pawns keep the game going.
        const { session, settled } = open();
        void session.newGame(analysed('only-move', 'k7/8/8/8/8/7p/1r5P/K7 w - - 0 1'));
        await settled();
        session.move('a1b2');
        expect((await settled()).verdicts).toEqual(['best', null]);
      });

      it('gives none in the opening', async () => {
        const { session, settled } = open();
        void session.newGame(analysed('only-move'));
        await settled();
        session.move(BEST);
        expect((await settled()).verdicts).toEqual([null, null]);
      });

      it('gives none on a hinted turn', async () => {
        const { session, settled } = open();
        void session.newGame(analysed('only-move', NO_OPENING));
        await settled();
        session.hint();
        await settled();
        session.move(BEST);
        expect((await settled()).verdicts).toEqual([null, null]);
      });
    });

    it('publishes the move at once, then the verdict, then lets the opponent search', async () => {
      const { session, settled, nextAny } = open();
      void session.newGame(analysed('judged'));
      await settled();
      session.move('h2h4');
      const events: unknown[] = [];
      for (;;) {
        const msg = await nextAny();
        if (msg.type === 'transcript') {
          const searches = msg.lines.filter((l) => /^go depth (9|3)$/.test(l.text));
          events.push(...searches.map((l) => l.text));
        }
        if (msg.type !== 'game') continue;
        events.push([msg.game.phase, msg.game.verdicts]);
        if (msg.game.phase === 'human') break;
      }
      expect(events).toEqual([
        ['thinking', [null]],
        'go depth 9',
        ['thinking', ['blunder']],
        'go depth 3',
        ['human', ['blunder', null]],
      ]);
    });

    it('sends no search lines of its own, leaving the eval bar to the opponent', async () => {
      const { session, settled, untilSettled } = open();
      void session.newGame(analysed('judged'));
      await settled();
      await answered(session, 1);
      expect(session.search).toBeUndefined();
      session.move('h2h4');
      const fens = searches(await untilSettled()).map((msg) => (msg as { fen: string }).fen);
      expect(new Set(fens)).toEqual(
        new Set([(applyUciMove(START_FEN, 'h2h4') as { fen: string }).fen]),
      );
    });

    it('judges a move that ends the game by its result, with no reply search', async () => {
      // White mates on f8, or stalemates on f7.
      const { session, settled } = open();
      void session.newGame({ ...analysed('judged'), fen: '7k/8/6K1/8/8/8/8/5Q2 w - - 0 1' });
      await settled();
      await answered(session, 1);
      session.move('f1f7');
      expect(await settled()).toMatchObject({
        phase: 'over',
        termination: 'stalemate',
        verdicts: ['blunder'],
        // The rules decide the move's score, which the feedback leaves out.
        feedback: [{ best: { score: { mate: 1 }, pv: expect.any(Array) } }],
      });
      expect(sent(session, 'go depth 9')).toBe(0);
    });

    it('judges a mate the engine did not rank first as best, with no line', async () => {
      // White mates on a8 or on f8.
      const fen = '7k/8/6K1/8/8/8/8/R4Q2 w - - 0 1';
      const mating = legalMoves(fen).filter((m) => outcome([m.fen])?.termination === 'checkmate');
      // The scored fake ranks the first legal move best.
      const other = mating.find((m) => m.uci !== legalMoves(fen)[0]!.uci)!;
      const { session, settled } = open();
      void session.newGame({ ...analysed('judged'), fen });
      await settled();
      await answered(session, 1);
      session.move(other.uci);
      expect(await settled()).toMatchObject({
        phase: 'over',
        termination: 'checkmate',
        verdicts: ['best'],
        feedback: [{}],
      });
    });

    describe('in a level game', () => {
      const steady = () => 0.99;
      const level = (humanColor: NewGameRequest['humanColor'], analysis?: true) =>
        ({ engineId: 'judged', humanColor, level: 5, analysis, fen: NO_OPENING }) as NewGameRequest;

      it("clears the hash before each of the opponent's turns that follows analysis", async () => {
        const { session, settled } = open(TIMEOUTS, undefined, steady);
        void session.newGame(level('black', true));
        await settled();
        // The opponent opened, with nothing analysed yet.
        expect(sent(session, 'ucinewgame')).toBe(0);
        session.move('e7e5');
        expect((await settled()).verdicts).toEqual([null, 'excellent', null]);
        const sentLines = session.takeTranscript()!.filter((l) => l.dir === 'sent');
        expect(sentLines.map((l) => l.text).filter((t) => /^(go|ucinewgame)/.test(t))).toEqual([
          'go depth 10',
          'go depth 9',
          'ucinewgame',
        ]);
      });

      it('leaves the hash alone without analysis', async () => {
        const { session, settled } = open(TIMEOUTS, undefined, steady);
        void session.newGame(level('white'));
        await settled();
        session.move('e2e4');
        expect((await settled()).moves).toHaveLength(2);
        expect(sent(session, 'ucinewgame')).toBe(0);
      });
    });

    describe('at a fixed strength', () => {
      const fixed = (humanColor: NewGameRequest['humanColor'], analysis?: true) =>
        ({
          engineId: 'fixed',
          humanColor,
          fixed: true,
          analysis,
          fen: NO_OPENING,
        }) as NewGameRequest;
      const strengthAndSearches = (session: GameSession) =>
        session
          .takeTranscript()!
          .filter((l) => l.dir === 'sent')
          .map((l) => l.text)
          .filter((t) => /^(go|ucinewgame|setoption name UCI_LimitStrength)/.test(t));

      it('limits only its own searches, clearing what analysis left in the hash first', async () => {
        const { session, settled } = open();
        void session.newGame(fixed('black', true));
        await settled();
        session.move('e7e5');
        expect((await settled()).verdicts).toEqual([null, 'excellent', null]);
        // The searches of the human's next turn may follow.
        expect(strengthAndSearches(session).slice(0, 8)).toEqual([
          'setoption name UCI_LimitStrength value true',
          'go movetime 3000',
          'setoption name UCI_LimitStrength value false',
          'go depth 10',
          'go depth 9',
          'ucinewgame',
          'setoption name UCI_LimitStrength value true',
          'go movetime 3000',
        ]);
      });

      it('hints at full strength', async () => {
        const { session, settled } = open();
        void session.newGame(fixed('black'));
        await settled();
        session.hint();
        expect((await settled()).hint).toBeDefined();
        expect(strengthAndSearches(session)).toEqual([
          'setoption name UCI_LimitStrength value true',
          'go movetime 3000',
          'setoption name UCI_LimitStrength value false',
          `go depth ${ANALYSIS.depth}`,
        ]);
      });

      it('is refused a limit, and a profile without an elo is refused it', async () => {
        const { session, next } = open();
        void session.newGame(game('fixed', 'white'));
        expect(await next()).toEqual({
          type: 'error',
          reason: expect.stringMatching(/ plays only at its own strength$/),
        });
        void session.newGame({ ...fixed('white'), engineId: 'judged' });
        expect(await next()).toEqual({
          type: 'error',
          reason: expect.stringMatching(/ has no fixed strength$/),
        });
        expect(session.state).toBeUndefined();
      });
    });

    it('leaves the hash alone in a limit game, analysis or not', async () => {
      const { session, settled } = open();
      void session.newGame(analysed('judged'));
      await settled();
      session.move('h2h4');
      expect((await settled()).verdicts).toEqual(['blunder', null]);
      expect(sent(session, 'ucinewgame')).toBe(0);
    });

    describe('takeback', () => {
      it('drops the verdicts with their moves, searching nothing for the turn it returns to', async () => {
        const { session, settled } = open();
        void session.newGame(analysed('judged'));
        await settled();
        session.move('h2h4');
        expect((await settled()).verdicts).toEqual(['blunder', null]);
        session.takeBack();
        expect(await settled()).toMatchObject({ moves: [], verdicts: [], feedback: [] });
        session.move('d2d3');
        expect((await settled()).verdicts).toEqual(['mistake', null]);
        expect(sent(session, `position fen ${START_FEN}`)).toBe(1);
      });

      it('forgets the searches of the turns it removes, which other moves may reach', async () => {
        const { session, settled } = open();
        void session.newGame(analysed('judged', NO_OPENING));
        await settled();
        session.move('e2e4');
        const stale = legalMoves((await settled()).fen)[0]!.uci;
        // Its own position search, the reply search, the opponent's, and the next turn's.
        await answered(session, 4);
        session.takeBack();
        await settled();
        session.move(BEST);
        const fresh = legalMoves((await settled()).fen)[0]!.uci;
        expect(fresh).not.toBe(stale);
        session.move(fresh);
        // The first move is the best one the feedback on e2e4 showed, so it earns no praise.
        expect((await settled()).verdicts).toEqual([null, null, 'best', null]);
      });

      it('judges a move replayed straight after one taken back during its position search', async () => {
        const { session, settled } = open();
        void session.newGame(analysed('judged'));
        await settled();
        // The search has not reached the engine yet, so the first move waits for it.
        session.move('h2h4');
        session.takeBack();
        session.move('h2h4');
        expect(await settled()).toMatchObject({ moves: [], verdicts: [] });
        expect((await settled()).verdicts).toEqual(['blunder', null]);
      });

      it('during a reply search leaves no verdict behind, and the game plays on', async () => {
        const { session, next, settled } = open();
        void session.newGame(analysed('held-reply'));
        await settled();
        session.move('e2e4');
        expect(await next()).toMatchObject({ game: { phase: 'thinking', verdicts: [null] } });
        await searching(session, 9, 1);
        session.takeBack();
        expect(await settled()).toMatchObject({ phase: 'human', moves: [], verdicts: [] });
        session.move('h2h4');
        const state = await settled();
        expect(state).toMatchObject({ phase: 'human', verdicts: ['blunder', null] });
        expect(state.moves).toHaveLength(2);
      });

      it("during the next turn's position search stops it, and the game plays on", async () => {
        const { session, settled } = open();
        void session.newGame(analysed('held-position', NO_OPENING));
        await settled();
        session.move('e2e4');
        expect((await settled()).verdicts).toEqual(['excellent', null]);
        await searching(session, 10, 2);
        session.takeBack();
        expect(await settled()).toMatchObject({ phase: 'human', moves: [], verdicts: [] });
        // A held search still running would hold the reply search queued behind it.
        session.move('h2h4');
        expect((await settled()).verdicts).toEqual(['blunder', null]);
      });
    });

    describe('resign', () => {
      it.each([
        ['a reply search', 'held-reply', 9, 1, [null]],
        ["the next turn's position search", 'held-position', 10, 2, ['excellent', null]],
      ] as const)('during %s ends the game there', async (_, engineId, depth, count, verdicts) => {
        const { session, take } = open();
        void session.newGame(analysed(engineId, NO_OPENING));
        await take((msg) => msg.type === 'game' && msg.game.phase === 'human');
        session.move('e2e4');
        await searching(session, depth, count);
        session.resign();
        const over = await take((msg) => msg.type === 'game' && msg.game.phase === 'over');
        expect(over).toMatchObject({ game: { termination: 'resignation', verdicts } });
        await sleep(100);
        expect(session.state).toEqual((over as { game: GameState }).game);
      });
    });

    it('searches the position first for a move that restarts a stopped engine', async () => {
      const { session, settled, logged } = open();
      void session.newGame(analysed('judged'));
      await settled();
      // Stopping the engine cancels the position search, which has not reached it yet.
      expect(session.stopEngineWhenIdle()).toBe(true);
      session.move('h2h4');
      expect((await settled()).verdicts).toEqual(['blunder', null]);
      expect(logged.filter((line) => line.includes('running'))).toHaveLength(2);
    });

    it('searches nothing at a takeback while a held game restarts its engine', async () => {
      const { session, settled } = open();
      void session.newGame(analysed('judged'));
      await settled();
      session.move('h2h4');
      expect((await settled()).verdicts).toEqual(['blunder', null]);
      // Stopping the engine cancels this turn's position search, so the takeback finds none kept.
      expect(session.stopEngineWhenIdle()).toBe(true);
      session.move('d2d3');
      session.takeBack();
      const back = await settled();
      expect(back).toMatchObject({ phase: 'human', verdicts: ['blunder', null] });
      await sleep(100);
      expect(session.state).toEqual(back);
      session.move('d2d3');
      expect((await settled()).verdicts).toEqual(['blunder', null, 'mistake', null]);
    });

    it('gives no verdict from a reply search stopped at its cap, logs it, and plays on', async () => {
      // The engine's own limit is a minute, so only the analysis cap ends this search in time.
      const { session, settled, logged } = open();
      void session.newGame(analysed('held-reply'));
      await settled();
      session.move('e2e4');
      const state = await settled();
      expect(state.verdicts).toEqual([null, null]);
      // The best move's row still shows; the move played has no score.
      expect(state.feedback).toEqual([{ best: expect.anything() }, null]);
      expect(state.moves).toHaveLength(2);
      expect(logged).toContain('StratChess (fake): analysis to depth 9 capped at 2000 ms');
    }, 15_000);

    it('gives no verdict to a move whose position search was capped, which it waits for', async () => {
      const { session, settled } = open({ ...TIMEOUTS, maxSearchMs: 300 });
      void session.newGame(analysed('held-position', NO_OPENING));
      await settled();
      session.move('e2e4');
      await settled();
      session.move('h2h4');
      const state = await settled();
      expect(state.verdicts).toEqual(['excellent', null, null, null]);
      expect(state.feedback!.slice(1)).toEqual([null, null, null]);
      // With no best move to compare with, the reply is not searched either.
      expect(sent(session, 'go depth 9')).toBe(1);
    });
  });

  describe('feedback', () => {
    const analysed = (engineId: string, humanColor: NewGameRequest['humanColor'] = 'white') =>
      ({ ...game(engineId, humanColor), analysis: true, fen: NO_OPENING }) as NewGameRequest;
    const BEST_SAN = sanMoves(NO_OPENING, [BEST])[0];

    it('gives the best move its score alone', async () => {
      const { session, settled } = open();
      void session.newGame(analysed('judged'));
      await settled();
      session.move(BEST);
      expect((await settled()).feedback).toEqual([{ score: { cp: 0 } }, null]);
    });

    it("gives another move its score, and the best move's with its line, capped", async () => {
      const { session, settled } = open();
      void session.newGame(analysed('judged'));
      await settled();
      session.move('h2h4');
      const state = await settled();
      const [played, reply] = state.feedback!;
      expect(reply).toBeNull();
      expect(played).toEqual({
        score: { cp: -200 },
        best: { score: { cp: 0 }, pv: expect.any(Array) },
      });
      expect(played!.best!.pv).toHaveLength(8);
      expect(played!.best!.pv[0]).toBe(BEST_SAN);
      // A browser that reattaches gets it with the game.
      expect(session.state).toEqual(state);
    });

    it.each([
      ['h2h4', 'above the best', { outscored: true }],
      ['a2a3', 'level with the best', {}],
    ])('marks the best as outscored only for a move scored %s: %s', async (move, _, mark) => {
      const { session, settled } = open();
      void session.newGame(analysed('outscoring'));
      await settled();
      session.move(move);
      const [played] = (await settled()).feedback!;
      expect(played!.best).toEqual({ score: { cp: 0 }, pv: expect.any(Array), ...mark });
    });

    it('names the best move even when the PV the engine sent leads with another', async () => {
      // The fake's normal mode answers b1c3 from the start, with a recorded PV of d2d4.
      const { session, settled } = open();
      void session.newGame({ ...game('normal', 'white'), analysis: true });
      await settled();
      session.move('e2e4');
      expect((await settled()).feedback![0]).toMatchObject({ best: { pv: ['Nc3'] } });
    });

    it.each([
      ['white', { cp: 40 }, { cp: -40 }],
      ['black', { cp: -40 }, { cp: 40 }],
    ] as const)(
      "scores from white's perspective for a human playing %s",
      async (color, best, score) => {
        const { session, settled } = open();
        void session.newGame(analysed('biased', color));
        const turn = await settled();
        const moves = legalMoves(turn.fen);
        // Not the best move, so both searches run.
        session.move(moves[1]!.uci);
        const state = await settled();
        const ply = state.moves.length - 2;
        expect(state.feedback![ply]).toMatchObject({ score, best: { score: best } });
      },
    );

    it('withholds praise from a best move that the feedback showed, after a takeback', async () => {
      const { session, settled } = open();
      void session.newGame(analysed('judged'));
      await settled();
      session.move(BEST);
      expect((await settled()).verdicts).toEqual(['best', null]);
      // Played, the best move showed no line, so it is praised again.
      session.takeBack();
      await settled();
      session.move(BEST);
      expect((await settled()).verdicts).toEqual(['best', null]);
      session.takeBack();
      await settled();
      session.move('h2h4');
      expect((await settled()).verdicts).toEqual(['blunder', null]);
      session.takeBack();
      await settled();
      session.move(BEST);
      const state = await settled();
      expect(state.verdicts).toEqual([null, null]);
      expect(state.feedback).toEqual([{ score: { cp: 0 } }, null]);
    });

    it('forgets what it showed on the turns a takeback removes, which other moves may reach', async () => {
      const { session, settled } = open();
      void session.newGame(analysed('judged'));
      await settled();
      session.move('h2h4');
      session.move(legalMoves((await settled()).fen)[1]!.uci);
      await settled();
      session.takeBack();
      await settled();
      session.takeBack();
      await settled();
      session.move(BEST);
      session.move(legalMoves((await settled()).fen)[0]!.uci);
      // Turn 0 showed its best move and stays shown; turn 2 is another position now.
      expect((await settled()).verdicts).toEqual([null, null, 'best', null]);
    });
  });

  describe('hints', () => {
    const FROM = { from: BEST.slice(0, 2) };
    const FULL = { ...FROM, to: BEST.slice(2, 4) };
    const error = async (next: () => Promise<ServerMessage>) => {
      const msg = await next();
      return msg.type === 'error' ? msg.reason : msg;
    };

    it('shows the piece, then where it goes, for one charge and one search', async () => {
      const { session, settled, next } = open();
      void session.newGame(game('judged', 'white'));
      const start = await settled();
      expect(start.hintsLeft).toBe(HINTS_PER_GAME);
      expect(start.hint).toBeUndefined();
      expect(sent(session, `go depth ${ANALYSIS.depth}`)).toBe(0);

      session.hint();
      expect(await settled()).toMatchObject({ hint: FROM, hintsLeft: HINTS_PER_GAME - 1 });
      session.hint();
      expect(await settled()).toMatchObject({ hint: FULL, hintsLeft: HINTS_PER_GAME - 1 });
      session.hint();
      expect(await error(next)).toBe('the hint is already showing');
      expect(sent(session, `go depth ${ANALYSIS.depth}`)).toBe(1);
    });

    it('shows one stage for two requests made before the first is answered', async () => {
      const { session, settled } = open();
      void session.newGame(game('judged', 'white'));
      await settled();
      session.hint();
      session.hint();
      const hinted = await settled();
      expect(hinted.hint).toEqual(FROM);
      await sleep(100);
      expect(session.state).toEqual(hinted);
    });

    it('goes with the move made, and runs out', async () => {
      const { session, settled, next } = open();
      void session.newGame(game('judged', 'white'));
      let state = await settled();
      for (let left = HINTS_PER_GAME - 1; left >= 0; left--) {
        session.hint();
        expect((await settled()).hintsLeft).toBe(left);
        session.move(legalMoves(state.fen)[0]!.uci);
        state = await settled();
        expect(state.hint).toBeUndefined();
        expect(state.hintsLeft).toBe(left);
      }
      session.hint();
      expect(await error(next)).toBe('no hints left');
      expect(session.state).toEqual(state);
    });

    it('is refused when it is not the human turn', async () => {
      const { session, settled, next } = open();
      session.hint();
      expect(await error(next)).toBe('no game in progress');
      void session.newGame(game('held', 'white'));
      await settled();
      session.move('e2e4');
      expect(await next()).toMatchObject({ game: { phase: 'thinking' } });
      session.hint();
      expect(await error(next)).toBe('not your turn');
    });

    describe('takeback', () => {
      it('brings back the hint of the turn it returns to, with no refund and no search', async () => {
        const { session, settled } = open();
        void session.newGame(game('judged', 'white'));
        await settled();
        session.hint();
        await settled();
        session.move('h2h4');
        await settled();
        session.takeBack();
        expect(await settled()).toMatchObject({
          moves: [],
          hint: FROM,
          hintsLeft: HINTS_PER_GAME - 1,
        });
        session.hint();
        expect(await settled()).toMatchObject({ hint: FULL, hintsLeft: HINTS_PER_GAME - 1 });
        expect(sent(session, `go depth ${ANALYSIS.depth}`)).toBe(1);
      });

      it('drops the hints of the turns it removes, but not what they cost', async () => {
        const { session, settled } = open();
        void session.newGame(game('judged', 'white'));
        await settled();
        session.move('e2e4');
        await settled();
        session.hint();
        expect((await settled()).hintsLeft).toBe(HINTS_PER_GAME - 1);
        session.takeBack();
        const back = await settled();
        expect(back.hint).toBeUndefined();
        expect(back.hintsLeft).toBe(HINTS_PER_GAME - 1);
        session.move('d2d4');
        const again = await settled();
        expect(again.moves).toHaveLength(2);
        expect(again.hint).toBeUndefined();
        session.hint();
        expect((await settled()).hintsLeft).toBe(HINTS_PER_GAME - 2);
      });
    });

    it('costs nothing when the search is capped', async () => {
      const { session, settled, next, logged } = open({ ...TIMEOUTS, maxSearchMs: 300 });
      void session.newGame(game('held-position', 'white'));
      await settled();
      session.move('e2e4');
      const state = await settled();
      session.hint();
      expect(await error(next)).toBe('no hint for this position');
      expect(session.state).toEqual(state);
      expect(logged).toContain(
        `StratChess (fake): analysis to depth ${ANALYSIS.depth} capped at ${ANALYSIS.capMs} ms`,
      );
    }, 15_000);

    it.each([
      [BEST, null],
      ['h2h4', 'blunder'],
    ])('leaves %s on a hinted turn with the verdict %s: faults only', async (move, verdict) => {
      const { session, settled } = open();
      void session.newGame({ ...game('judged', 'white'), analysis: true, fen: NO_OPENING });
      await settled();
      session.hint();
      await settled();
      session.move(move);
      expect((await settled()).verdicts).toEqual([verdict, null]);
    });

    it('judges nothing in a game that asked for no verdicts', async () => {
      // White mates on f8, or stalemates on f7: a move that ends the game is judged without a search.
      const { session, settled } = open();
      void session.newGame({ ...game('judged', 'white'), fen: '7k/8/6K1/8/8/8/8/5Q2 w - - 0 1' });
      await settled();
      session.hint();
      await settled();
      session.move('f1f7');
      const over = await settled();
      expect(over).toMatchObject({ phase: 'over', termination: 'stalemate' });
      expect('verdicts' in over).toBe(false);
    });

    it("clears the hash a hint's search wrote to before a level's turn", async () => {
      const { session, settled } = open(TIMEOUTS, undefined, () => 0.99);
      void session.newGame({ engineId: 'judged', humanColor: 'white', level: 5 });
      await settled();
      session.hint();
      await settled();
      session.move('e2e4');
      expect((await settled()).moves).toHaveLength(2);
      expect(sent(session, 'ucinewgame')).toBe(1);
    });

    describe('in a held game', () => {
      it('restarts the engine', async () => {
        const { session, settled, logged } = open();
        void session.newGame(game('judged', 'white'));
        await settled();
        expect(session.stopEngineWhenIdle()).toBe(true);
        session.keepEngine();
        session.hint();
        expect((await settled()).hint).toEqual(FROM);
        expect(logged.filter((line) => line.includes('running'))).toHaveLength(2);
      });

      it('stops the engine it restarted once the hint is shown, if nobody is connected', async () => {
        const { session, settled, logged } = open();
        void session.newGame(game('judged', 'white'));
        await settled();
        expect(session.stopEngineWhenIdle()).toBe(true);
        session.keepEngine();
        session.hint();
        // The grace period runs out again during the restart.
        expect(session.stopEngineWhenIdle()).toBe(false);
        expect((await settled()).hint).toEqual(FROM);
        // A move then needs a third engine: the hint's was stopped.
        session.move(BEST);
        await settled();
        expect(logged.filter((line) => line.includes('running'))).toHaveLength(3);
      });

      it('is refused, keeping the game, when the engines are all taken', async () => {
        const slots = new EngineSlots(1);
        const { session, settled, take } = open(TIMEOUTS, slots);
        void session.newGame(game('judged', 'white'));
        const state = await settled();
        expect(session.stopEngineWhenIdle()).toBe(true);
        await vi.waitFor(() => expect(slots.take()).toBe(true));
        session.hint();
        const refused = await take((msg) => msg.type === 'error');
        expect(refused).toMatchObject({ reason: 'limit of 1 engines reached, try again later' });
        expect(session.state).toEqual(state);
      });
    });
  });
});

/**
 * A human move after which neither side's next move ends the game, so an engine that surrenders
 * goes on doing so: the capture that gains the most, or else the first quiet move.
 */
function steadyHumanMove(game: GameState): string {
  const positions = [game.startFen];
  for (const move of game.moves)
    positions.push((applyUciMove(positions.at(-1)!, move) as { fen: string }).fen);
  const sign = turn(game.fen) === 'white' ? 1 : -1;
  const moves = legalMoves(game.fen).filter(
    (m) =>
      !outcome([...positions, m.fen]) &&
      legalMoves(m.fen).every((reply) => !outcome([...positions, m.fen, reply.fen])),
  );
  return moves.reduce((a, b) =>
    sign * materialBalance(b.fen) > sign * materialBalance(a.fen) ? b : a,
  ).uci;
}
