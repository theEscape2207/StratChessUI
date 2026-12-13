// Each browser's current game on disk, so that a server restart loses none. Only what replaying the
// moves cannot give back is kept; an engine's transcript and live search are not.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  applyUciMove,
  parseStartFen,
  parseStrength,
  type Color,
  type Feedback,
  type Hint,
  type Outcome,
  type Score,
  type Strength,
  type Verdict,
} from '@stratchess-ui/shared';
import type { Scored } from './session.ts';

/** Bump it when a game saved before a change can no longer be read as it is. */
const VERSION = 1;

/**
 * Values by ply, as pairs: JSON would turn the holes of an array into `null`, which for a position
 * search means that it ran and found nothing.
 */
type ByPly<T> = [ply: number, value: T][];

export type SavedGame = {
  engineId: string;
  engineName: string;
  engineIdName?: string;
  startFen: string;
  moves: string[];
  humanColor: Color;
  strength: Strength;
  /**
   * Set once the game is over by rule or by resignation. An engine failure is not kept: the game
   * plays on after a restart, when the engine may have been mended.
   */
  end?: Outcome;
  /** Both present in a game asked for verdicts, with one entry per move. */
  verdicts?: (Verdict | null)[];
  feedback?: (Feedback | null)[];
  hintsLeft: number;
  eval?: Score;
  surrenderedTurns: number;
  hints: ByPly<Hint>;
  /** The plies whose best move has been shown. */
  revealed: number[];
  best: ByPly<Scored | null>;
};

/** A saved game with the position after each number of its moves. */
export type RestoredGame = SavedGame & { positions: string[] };

export function toPairs<T>(values: readonly (T | undefined)[]): ByPly<T> {
  return values.flatMap((value, ply): ByPly<T> => (value === undefined ? [] : [[ply, value]]));
}

export function fromPairs<T>(pairs: ByPly<T>): (T | undefined)[] {
  const values: (T | undefined)[] = [];
  for (const [ply, value] of pairs) values[ply] = value;
  return values;
}

/** Where the saved games' text lives. */
export interface GameFile {
  /** Undefined when nothing has been saved. */
  read(): string | undefined;
  write(text: string): void;
  /** Moves text that cannot be used out of the way of the next write. */
  setAside(): void;
}

export function memoryGameFile(text?: string): GameFile {
  return {
    read: () => text,
    write: (next) => void (text = next),
    setAside: () => void (text = undefined),
  };
}

export function diskGameFile(path: string): GameFile {
  return {
    read: () => (existsSync(path) ? readFileSync(path, 'utf8') : undefined),
    write: (text) => {
      mkdirSync(dirname(path), { recursive: true });
      // Renamed into place, so a crash or a power cut leaves the old file or the new one.
      writeFileSync(`${path}.tmp`, text, { flush: true });
      renameSync(`${path}.tmp`, path);
    },
    setAside: () => renameSync(path, `${path}.bad`),
  };
}

export type SavedGamesOptions = {
  file: GameFile;
  isPaired: (token: string) => boolean;
  log: (text: string) => void;
};

/**
 * The games by pairing token, a credential: no line logged here may carry one, nor the message of a
 * `JSON.parse` error, which quotes part of the text it failed on.
 */
export class SavedGames {
  private readonly options: SavedGamesOptions;
  /** All that the file holds, as each save writes it whole. */
  private readonly games = new Map<string, SavedGame>();

  constructor(options: SavedGamesOptions) {
    this.options = options;
  }

  /** The games of browsers still paired. Nothing in the file stops the server from starting. */
  load(): Map<string, RestoredGame> {
    const restored = new Map<string, RestoredGame>();
    let revoked = false;
    for (const [token, raw] of Object.entries(this.readFile())) {
      if (this.isRevoked(token)) {
        revoked = true;
        continue;
      }
      const game = parseSavedGame(raw);
      if (!game) {
        this.options.log('dropped a saved game that could not be read');
        continue;
      }
      const { positions, ...saved } = game;
      this.games.set(token, saved);
      restored.set(token, { ...saved, positions });
    }
    if (revoked) this.write();
    return restored;
  }

  /** A failed write costs nothing yet: the game is still in memory, and the next one has it all. */
  save(token: string, game: SavedGame): void {
    this.games.set(token, game);
    this.write();
  }

  private write(): void {
    try {
      const games = Object.fromEntries(this.games);
      this.options.file.write(JSON.stringify({ version: VERSION, games }));
    } catch (error) {
      this.options.log(`could not save the games: ${errorCode(error)}`);
    }
  }

  private readFile(): Record<string, unknown> {
    const { file, log } = this.options;
    try {
      const text = file.read();
      if (text === undefined) return {};
      const json: unknown = JSON.parse(text);
      if (isObject(json) && json.version === VERSION && isObject(json.games)) return json.games;
    } catch {
      // Damaged: set aside below, as another version's file is.
    }
    log('the saved games are damaged or from another version, starting without them');
    try {
      file.setAside();
    } catch (error) {
      log(`could not set the saved games aside: ${errorCode(error)}`);
    }
    return {};
  }

  /** Pairings that cannot be read revoke nothing. */
  private isRevoked(token: string): boolean {
    try {
      return !this.options.isPaired(token);
    } catch {
      return false;
    }
  }
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'unknown error';
}

type Check<T> = (value: unknown) => value is T;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isScore = (v: unknown): v is Score =>
  isObject(v) && (Number.isFinite(v.cp) || Number.isFinite(v.mate));
const isHint = (v: unknown): v is Hint =>
  isObject(v) && isString(v.from) && optional(isString)(v.to);
const isLine = (v: unknown): v is { score: Score; pv: string[] } =>
  isObject(v) && isScore(v.score) && listOf(isString)(v.pv);
const isFeedback = (v: unknown): v is Feedback =>
  isObject(v) && optional(isScore)(v.score) && optional(isLine)(v.best);
const isSecond = (v: unknown): v is NonNullable<Scored['second']> =>
  isObject(v) && isString(v.move) && Number.isFinite(v.cp) && isScore(v.score);
const isScored = (v: unknown): v is Scored =>
  isLine(v) &&
  'bestMove' in v &&
  isString(v.bestMove) &&
  'cp' in v &&
  Number.isFinite(v.cp) &&
  optional(isSecond)('second' in v ? v.second : undefined);
const isOutcome = (v: unknown): v is Outcome =>
  isObject(v) && isString(v.result) && isString(v.termination);

function optional<T>(check: Check<T>): Check<T | undefined> {
  return (v): v is T | undefined => v === undefined || check(v);
}

function orNull<T>(check: Check<T>): Check<T | null> {
  return (v): v is T | null => v === null || check(v);
}

function listOf<T>(check: Check<T>): Check<T[]> {
  return (v): v is T[] => Array.isArray(v) && v.every(check);
}

/** The game, if it has every field in its place and its moves are legal. */
function parseSavedGame(raw: unknown): RestoredGame | undefined {
  if (!isObject(raw)) return undefined;
  const { startFen, moves, strength } = raw;
  if (!isString(startFen) || !listOf(isString)(moves)) return undefined;
  const positions = replay(startFen, moves);
  const parsedStrength = isObject(strength) && parseStrength(strength);
  if (!positions || !parsedStrength) return undefined;
  const isPly = (v: unknown): v is number => isCount(v) && v <= moves.length;
  const byPly =
    <T>(check: Check<T>): Check<ByPly<T>> =>
    (v): v is ByPly<T> =>
      Array.isArray(v) && v.every((p) => Array.isArray(p) && isPly(p[0]) && check(p[1]));
  const perMove = <T>(v: unknown, check: Check<T>) =>
    listOf(orNull(check))(v) && v.length === moves.length;
  const judged = raw.verdicts !== undefined || raw.feedback !== undefined;
  const valid =
    isString(raw.engineId) &&
    isString(raw.engineName) &&
    optional(isString)(raw.engineIdName) &&
    (raw.humanColor === 'white' || raw.humanColor === 'black') &&
    optional(isOutcome)(raw.end) &&
    (!judged || (perMove(raw.verdicts, isString) && perMove(raw.feedback, isFeedback))) &&
    isCount(raw.hintsLeft) &&
    optional(isScore)(raw.eval) &&
    isCount(raw.surrenderedTurns) &&
    byPly(isHint)(raw.hints) &&
    listOf(isPly)(raw.revealed) &&
    byPly(orNull(isScored))(raw.best);
  return valid ? { ...(raw as SavedGame), strength: parsedStrength, positions } : undefined;
}

/** The position after each number of moves, unless one is illegal. */
function replay(startFen: string, moves: readonly string[]): string[] | undefined {
  const start = parseStartFen(startFen);
  if (!start.ok) return undefined;
  const positions = [start.fen];
  for (const uci of moves) {
    const result = applyUciMove(positions.at(-1)!, uci);
    if (!result.ok) return undefined;
    positions.push(result.fen);
  }
  return positions;
}
