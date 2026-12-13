// Messages over the game WebSocket. The server owns the game; the client only proposes moves.

export type Color = 'white' | 'black';

export type SearchLimit = { depth: number } | { movetimeMs: number };

/** Bounds the new-game form offers and the server enforces. Limits are never shown as Elo. */
export const LIMIT_RANGES = {
  depth: { min: 1, max: 40 },
  movetimeMs: { min: 100, max: 60_000 },
};

/**
 * Levels of the beginner opponent, which the server's level table defines. Never shown as Elo: a
 * level is a policy of deliberate mistakes, not a measured strength.
 */
export const LEVEL_RANGE = { min: 1, max: 5 };

/**
 * A plain search with a limit, a level of the beginner opponent, or `fixed`: the strength the host
 * set on a reduced-strength profile, which is never shown. Exactly one of them.
 */
export type Strength = { limit: SearchLimit } | { level: number } | { fixed: true };

/** A FEN is about 90 characters at most; anything far longer is not one. */
export const MAX_FEN_LENGTH = 128;

/** Moves in a side line, which keeps an `analyse` request well inside `MAX_MESSAGE_BYTES`. */
export const MAX_LINE_PLIES = 100;

/** Without a `fen`, the game starts from the standard position. */
export type NewGameRequest = {
  humanColor: Color;
  engineId: string;
  fen?: string;
  /** Asks for a verdict on each of the human's moves. */
  analysis?: true;
} & Strength;

export type ClientMessage =
  | { type: 'move'; uci: string }
  /** No arguments: the server works out the target from its own state. */
  | { type: 'takeback' }
  | { type: 'resign' }
  /** For the turn the server is at: its first stage, or the second of one already shown. */
  | { type: 'hint' }
  | ({ type: 'new-game' } & NewGameRequest)
  /**
   * A live search of a finished game's position after `ply` moves, 0 to the game's length, which
   * supersedes any running one. The server derives the position from its own moves. `line`: a
   * side line, 1 to `MAX_LINE_PLIES` moves in UCI played from there, searched at its end instead.
   */
  | { type: 'analyse'; ply: number; line?: string[] }
  /** Ends the live search and frees its engine. */
  | { type: 'analyse-stop' };

/**
 * `levels`: the profile plays the beginner opponent's levels as well as limits. `fixed`: it plays
 * only at its own reduced strength, with no limit or level to choose.
 */
export type EngineChoice = { id: string; name: string; levels?: true; fixed?: true };

export type GamePhase = 'starting' | 'human' | 'thinking' | 'over';

export type Termination =
  | 'checkmate'
  | 'stalemate'
  | 'insufficient material'
  | 'fifty-move rule'
  | 'threefold repetition'
  | 'resignation';

export type Outcome = { result: Color | 'draw'; termination: Termination };

/** How a move of the human's compares with the engine's best, by the win chance it gave up. */
export type Verdict = 'great' | 'best' | 'excellent' | 'inaccuracy' | 'mistake' | 'blunder';

/**
 * A hint for the human's turn, in two stages: the square of the piece to move, then the square it
 * goes to as well.
 */
export type Hint = { from: string; to?: string };

/** The scores behind a verdict, and the engine's line, for MoveFeedback. */
export type Feedback = {
  /**
   * The move played, from white's perspective; absent when its search was capped or the rules
   * decided the game.
   */
  score?: Score;
  /**
   * The engine's best move instead, absent when it was the move played or the move played mated.
   * The PV, in SAN from the position before the move, starts with the best move. `outscored`: the
   * move played scored higher in its own search, so the best is shown as the alternative.
   */
  best?: { score: Score; pv: string[]; outscored?: true };
};

export type GameState = {
  /** The position the game started from, normalised. */
  startFen: string;
  fen: string;
  /** The game so far from `startFen`, in standard UCI. */
  moves: string[];
  lastMove?: string;
  humanColor: Color;
  /** The profile's name, the same throughout the game. */
  engineName: string;
  /** The engine's own UCI `id name`, once its handshake is done, if it sent one. */
  engineIdName?: string;
  phase: GamePhase;
  /** Set, with how it ended, when the game ended by rule. */
  result?: Color | 'draw';
  termination?: Termination;
  /** Set when the game ended for another reason, such as an engine failure. */
  reason?: string;
  /** The game was asked for verdicts. */
  analysis?: true;
  /**
   * With `analysis`, one entry per move: `null` for the engine's moves, and for a move of the
   * human's that has no verdict, or none yet.
   */
  verdicts?: (Verdict | null)[];
  /**
   * With `analysis`, one entry per move: `null` for the engine's moves, and for a move of the
   * human's whose position search gave nothing, or none yet.
   */
  feedback?: (Feedback | null)[];
  /** Turns the human can still ask a hint for. A turn costs one, whatever its stages. */
  hintsLeft: number;
  /** The hint shown for the turn the game is at, which a takeback to the turn brings back. */
  hint?: Hint;
  /**
   * A level game's evaluation from white's perspective: the ranking's score of the opponent's last
   * move. A takeback clears it.
   */
  eval?: Score;
} & Strength;

/** Whether a hint request shows anything: a turn's second stage is free, its first is not. */
export function canHint(game: Pick<GameState, 'phase' | 'hintsLeft' | 'hint'>): boolean {
  if (game.phase !== 'human') return false;
  return game.hint ? !game.hint.to : game.hintsLeft > 0;
}

/**
 * Whether a takeback has a turn of the human's to return to. While the engine thinks, the last move
 * is the human's. On the human's turn the last two moves are the human's and the engine's reply;
 * with fewer, the human has not moved yet.
 */
export function canTakeBack(game: Pick<GameState, 'phase' | 'moves'>): boolean {
  if (game.phase === 'thinking') return game.moves.length >= 1;
  return game.phase === 'human' && game.moves.length >= 2;
}

/** Not while starting: `newGame` takes its turn once the engine is up, whatever has happened. */
export function canResign(game: Pick<GameState, 'phase'>): boolean {
  return game.phase === 'human' || game.phase === 'thinking';
}

export type Score = { cp: number } | { mate: number };

/** One line of the engine's search, from white's perspective; absent fields were not reported. */
export type SearchReport = {
  depth?: number;
  seldepth?: number;
  score?: Score;
  /** Set when the score is only a bound from an aspiration fail. */
  bound?: 'lower' | 'upper';
  nodes?: number;
  nps?: number;
  /** In SAN, cut at the first move that is not legal. */
  pv?: string[];
};

/** A search line and the position searched, which the board has left once the engine moves. */
export type SearchUpdate = { fen: string; info: SearchReport };

/**
 * A line of the live search of a finished game's position after `ply` moves. `done` marks the
 * search's final line, which a position with no legal moves gets at once, with an empty `info`.
 * For a side line `ply` is where it leaves the game and `fen` its end, which together tell it from
 * the game's own position.
 */
export type AnalysisUpdate = SearchUpdate & { ply: number; done?: true };

/** One line to or from the engine; `stderr` lines are received too, on the other stream. */
export type TranscriptLine = { dir: 'sent' | 'received' | 'stderr'; text: string };

/** Lines kept of a game's transcript, by the server and by the browser alike. */
export const TRANSCRIPT_LINES = 1000;

/** Longer lines are cut, which bounds a transcript at about a megabyte. */
export const MAX_TRANSCRIPT_LINE = 1024;

/** The transcript with more lines added, keeping the newest `TRANSCRIPT_LINES`. */
export function appendTranscript(
  lines: readonly TranscriptLine[],
  more: readonly TranscriptLine[],
): TranscriptLine[] {
  return [...lines, ...more].slice(-TRANSCRIPT_LINES);
}

export type ServerMessage =
  /** With `hasGame` false no `game` follows, so a page still showing one shows one that is gone. */
  /** `analysis`: the host has an engine for the live search of a finished game. */
  | { type: 'hello'; engines: EngineChoice[]; hasGame: boolean; analysis?: true }
  | { type: 'game'; game: GameState }
  | ({ type: 'search' } & SearchUpdate)
  | ({ type: 'analysis' } & AnalysisUpdate)
  /** New lines of the current game's transcript; with `reset`, all of it, replacing the last. */
  | { type: 'transcript'; lines: TranscriptLine[]; reset?: true }
  | { type: 'error'; reason: string };

/** Why the server closed the game WebSocket; none of them is worth reconnecting for. */
export const CLOSE_CODES = {
  /** The token is unknown or was revoked: pair again. */
  notPaired: 4401,
  /** This browser opened the game in another tab or a reloaded page. */
  replaced: 4000,
};

export const MAX_MESSAGE_BYTES = 4096;

export function parseClientMessage(raw: string): ClientMessage | undefined {
  if (raw.length > MAX_MESSAGE_BYTES) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const msg = value as Record<string, unknown>;
  if (msg.type === 'move' && typeof msg.uci === 'string') return { type: 'move', uci: msg.uci };
  if (msg.type === 'takeback') return { type: 'takeback' };
  if (msg.type === 'resign') return { type: 'resign' };
  if (msg.type === 'hint') return { type: 'hint' };
  if (msg.type === 'analyse') return parseAnalyse(msg);
  if (msg.type === 'analyse-stop') return { type: 'analyse-stop' };
  if (msg.type !== 'new-game') return undefined;
  const strength = parseStrength(msg);
  if (msg.humanColor !== 'white' && msg.humanColor !== 'black') return undefined;
  if (typeof msg.engineId !== 'string' || !strength) return undefined;
  const request: NewGameRequest = {
    humanColor: msg.humanColor,
    engineId: msg.engineId,
    ...strength,
  };
  if (msg.analysis === true) request.analysis = true;
  else if (msg.analysis !== undefined) return undefined;
  if (msg.fen === undefined) return { type: 'new-game', ...request };
  if (typeof msg.fen !== 'string' || msg.fen.length > MAX_FEN_LENGTH) return undefined;
  return { type: 'new-game', ...request, fen: msg.fen };
}

function parseAnalyse({ ply, line }: Record<string, unknown>): ClientMessage | undefined {
  if (!Number.isInteger(ply) || (ply as number) < 0) return undefined;
  const request = { type: 'analyse' as const, ply: ply as number };
  if (line === undefined) return request;
  if (!Array.isArray(line) || line.length < 1 || line.length > MAX_LINE_PLIES) return undefined;
  return line.every(isUciLength) ? { ...request, line } : undefined;
}

const isUciLength = (move: unknown): move is string =>
  typeof move === 'string' && (move.length === 4 || move.length === 5);

const inRange = (n: unknown, range: { min: number; max: number }): n is number =>
  Number.isInteger(n) && (n as number) >= range.min && (n as number) <= range.max;

export function parseStrength(msg: Record<string, unknown>): Strength | undefined {
  const given = [msg.limit, msg.level, msg.fixed].filter((v) => v !== undefined).length;
  if (given > 1) return undefined;
  if (msg.fixed !== undefined) return msg.fixed === true ? { fixed: true } : undefined;
  if (msg.level !== undefined)
    return inRange(msg.level, LEVEL_RANGE) ? { level: msg.level } : undefined;
  const limit = parseLimit(msg.limit);
  return limit && { limit };
}

function parseLimit(value: unknown): SearchLimit | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const limit = value as Record<string, unknown>;
  if (inRange(limit.depth, LIMIT_RANGES.depth)) return { depth: limit.depth };
  if (inRange(limit.movetimeMs, LIMIT_RANGES.movetimeMs)) return { movetimeMs: limit.movetimeMs };
  return undefined;
}
