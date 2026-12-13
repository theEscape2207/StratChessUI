// The live search of a finished game's positions, in an engine of its own on the host's analysis
// profile. It holds a slot only while it searches and for an idle period after, as a phone left on
// review would otherwise keep one.
import { legalMoves, type AnalysisUpdate, type ServerMessage } from '@stratchess-ui/shared';
import type { EngineProfile } from '../engines/profiles.ts';
import {
  EngineError,
  SearchCancelledError,
  UciEngine,
  type SearchResult,
  type Timeouts,
} from '../uci/engine.ts';
import type { SearchInfo } from '../uci/protocol.ts';
import type { EngineSlots } from './engine-slots.ts';
import { searchReport, withBestMoveFirst } from './search-report.ts';
import { Throttle } from './throttle.ts';

/** Per position, as on Lichess. */
export const ANALYSIS_LIMIT = { movetimeMs: 8000 };

/** Side-line positions whose final line is kept, as a browser may ask for any number of them. */
export const KEPT_LINE_FINALS = 64;

export type ReviewAnalysisOptions = {
  profile: EngineProfile;
  slots: EngineSlots;
  timeouts?: Partial<Timeouts>;
  startFen: string;
  /** The finished game's moves from `startFen`, in standard UCI. */
  moves: readonly string[];
  /** The position after each number of moves, `moves.length + 1` in all. */
  positions: readonly string[];
  /** How long the engine outlives its last search with no new request. */
  idleMs: number;
  reportIntervalMs: number;
  send: (msg: ServerMessage) => void;
  /** No slot was free for the engine. */
  refuseAtLimit: () => void;
  log: (text: string) => void;
  transcriptTail: number;
};

type Final = { type: 'analysis' } & AnalysisUpdate & { done: true };

/** Moves played from a position of the game, in standard UCI, and the position they reach. */
export type SideLine = { moves: readonly string[]; fen: string };

/** The game's position after `ply` moves, or the end of a side line from there. */
type Target = { ply: number; line: readonly string[]; fen: string };

/** One request's search: anything from a request no longer current is stale. */
type Request = { target: Target; feed: Throttle<SearchInfo> };

export class ReviewAnalysis {
  private readonly options: ReviewAnalysisOptions;
  /**
   * Each ply's final line, kept with the game: stepping back and forth is the main use, and a
   * search again would cost the whole time limit for little more depth.
   */
  private readonly finals: Final[] = [];
  /**
   * The same for side lines, oldest first, apart so that they never push out the game's. Keyed by
   * `lineKey` rather than by FEN, as the moves before a position affect its score.
   */
  private readonly lineFinals = new Map<string, Final>();
  private engine?: UciEngine;
  private starting?: Promise<UciEngine | undefined>;
  /** A stopped engine still exiting, whose slot a restart must wait for. */
  private quitting?: Promise<unknown>;
  /** Bumped by `stop`, so that an engine still starting then quits once it is up. */
  private life = 0;
  private request?: Request;
  private idleTimer?: ReturnType<typeof setTimeout>;

  constructor(options: ReviewAnalysisOptions) {
    this.options = options;
  }

  /**
   * Searches the position after `ply` moves, or the end of a side line from there. The caller has
   * checked that `ply` is in the game and that the line's moves are legal.
   */
  analyse(ply: number, sideLine?: SideLine): void {
    clearTimeout(this.idleTimer);
    this.supersede();
    const target: Target = {
      ply,
      line: sideLine?.moves ?? [],
      fen: sideLine?.fen ?? this.options.positions[ply]!,
    };
    const known = this.kept(target) ?? withoutMoves(target);
    if (known) {
      this.options.send(known);
      return this.idle();
    }
    const { reportIntervalMs } = this.options;
    const { fen } = target;
    const feed = new Throttle<SearchInfo>((info) => {
      this.options.send({ type: 'analysis', ply, fen, info: searchReport(fen, info) });
    }, reportIntervalMs);
    const request = { target, feed };
    this.request = request;
    void this.search(request);
  }

  /** Quits the engine, freeing its slot once it has exited; the next request restarts it. */
  async stop(): Promise<void> {
    this.life++;
    clearTimeout(this.idleTimer);
    this.supersede();
    const { engine, starting } = this;
    this.engine = undefined;
    this.starting = undefined;
    const quitting = Promise.all([engine?.quit(), starting, this.quitting]);
    this.quitting = quitting;
    await quitting;
    if (this.quitting === quitting) this.quitting = undefined;
  }

  /** Cancels the running search; its throttled lines are dropped, not flushed. */
  private supersede(): void {
    if (!this.request) return;
    this.request.feed.cancel();
    this.request = undefined;
    void this.engine?.stop();
  }

  private kept(target: Target): Final | undefined {
    return target.line.length ? this.lineFinals.get(lineKey(target)) : this.finals[target.ply];
  }

  private keep(target: Target, final: Final): void {
    if (!target.line.length) {
      this.finals[target.ply] = final;
      return;
    }
    this.lineFinals.set(lineKey(target), final);
    if (this.lineFinals.size <= KEPT_LINE_FINALS) return;
    const [oldest] = this.lineFinals.keys();
    this.lineFinals.delete(oldest!);
  }

  private async search(request: Request): Promise<void> {
    const engine = await this.ready(request);
    if (!engine || this.request !== request) return;
    const { target, feed } = request;
    const { ply, line, fen } = target;
    const { startFen, moves } = this.options;
    let result: SearchResult;
    try {
      // Every move from the start rather than the position alone, so the engine can see repetitions.
      result = await engine.search(
        {
          fen: startFen,
          moves: [...moves.slice(0, ply), ...line],
          limit: ANALYSIS_LIMIT,
          multiPv: 1,
        },
        (info) => {
          // A line without a score (a future currmove line) would blank the display.
          if (info.score) feed.push(info);
        },
      );
    } catch (error) {
      feed.cancel();
      if (!(error instanceof SearchCancelledError)) this.fail(error, engine);
      return;
    }
    feed.cancel();
    if (this.request !== request) return;
    this.request = undefined;
    const info = searchReport(fen, withBestMoveFirst(result.info, result.bestMove));
    const final: Final = { type: 'analysis', ply, fen, info, done: true };
    this.keep(target, final);
    this.options.send(final);
    this.idle();
  }

  /** The engine for `request`, started in a slot of its own if need be; undefined if none. */
  private async ready(request: Request): Promise<UciEngine | undefined> {
    await this.quitting;
    if (this.request !== request) return undefined;
    // One that exited while idle has freed its slot already.
    if (this.engine && !this.engine.alive) this.engine = undefined;
    if (this.engine) return this.engine;
    if (!this.starting) {
      if (!this.options.slots.take()) {
        this.request = undefined;
        this.options.refuseAtLimit();
        return undefined;
      }
      this.starting = this.start();
    }
    return this.starting;
  }

  /** Starts the engine in a slot `ready` has taken; undefined if it failed or was stopped. */
  private async start(): Promise<UciEngine | undefined> {
    const { profile, slots, timeouts } = this.options;
    const life = this.life;
    let engine: UciEngine;
    try {
      engine = await UciEngine.start(profile, timeouts, undefined, () => slots.free());
    } catch (error) {
      if (life === this.life) {
        this.starting = undefined;
        this.fail(error);
      }
      return undefined;
    }
    if (life !== this.life) {
      await engine.quit();
      return undefined;
    }
    this.starting = undefined;
    this.engine = engine;
    this.options.log(`${profile.name}: running ${engine.name ?? 'an engine with no id name'}`);
    return engine;
  }

  /** Drops a failed engine, unless it is one already stopped; the game is over, so untouched. */
  private fail(error: unknown, engine?: UciEngine): void {
    if (engine && engine !== this.engine) return;
    this.engine = undefined;
    void engine?.quit();
    this.request?.feed.cancel();
    this.request = undefined;
    const { profile, transcriptTail } = this.options;
    const message = (error as Error).message;
    const transcript = error instanceof EngineError ? error.transcript.slice(-transcriptTail) : [];
    this.options.log([`${profile.name}: analysis failed: ${message}`, ...transcript].join('\n'));
    this.options.send({ type: 'error', reason: `analysis engine failed: ${message}` });
  }

  private idle(): void {
    clearTimeout(this.idleTimer);
    if (!this.engine && !this.starting) return;
    this.idleTimer = setTimeout(() => void this.stop(), this.options.idleMs);
  }
}

const lineKey = ({ ply, line }: Target) => [ply, ...line].join(' ');

/**
 * A mated or stalemated side has no move to search: an engine answers `bestmove 0000` there, which
 * `UciEngine` takes for a failure.
 */
function withoutMoves({ ply, fen }: Target): Final | undefined {
  if (legalMoves(fen).length > 0) return undefined;
  return { type: 'analysis', ply, fen, info: {}, done: true };
}
