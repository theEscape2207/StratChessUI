// One game for each paired browser, held until that browser replaces it, across server restarts too,
// so a phone that locks or loses its network resumes it. Its engine outlives the socket only for a
// grace period, as a held engine would keep a slot, its Hash, and a lock on the executable.
import { CLOSE_CODES, type ClientMessage, type ServerMessage } from '@stratchess-ui/shared';
import type { EngineProfile } from '../engines/profiles.ts';
import type { Timeouts } from '../uci/engine.ts';
import { EngineSlots } from './engine-slots.ts';
import type { SavedGames } from './saved-games.ts';
import { GameSession } from './session.ts';

export type Connection = {
  /** The browser's remote address, for the log. */
  address: string;
  send(msg: ServerMessage): void;
  close(code: number, reason: string): void;
};

export type ControllerOptions = {
  profiles: readonly EngineProfile[];
  graceMs: number;
  /** How many engine processes may run at once, across all browsers. */
  engineLimit: number;
  timeouts?: Partial<Timeouts>;
  savedGames: SavedGames;
  log: (text: string) => void;
};

type Browser = {
  token: string;
  connection?: Connection;
  session: GameSession;
  graceTimer?: ReturnType<typeof setTimeout>;
};

export class Controller {
  private readonly options: ControllerOptions;
  private readonly slots: EngineSlots;
  /** Keyed by pairing token, a credential: keep the keys and `Browser.token` out of the log. */
  private readonly browsers = new Map<string, Browser>();
  private readonly browserOf = new WeakMap<Connection, Browser>();

  constructor(options: ControllerOptions) {
    this.options = options;
    this.slots = new EngineSlots(options.engineLimit);
    const saved = options.savedGames.load();
    for (const [token, game] of saved) this.addBrowser(token).session.restore(game);
    if (saved.size)
      options.log(`restored ${saved.size} saved ${saved.size === 1 ? 'game' : 'games'}`);
  }

  /** Gives the browser's game to its new connection, closing any older one. */
  attach(token: string, connection: Connection): void {
    const known = this.browsers.get(token);
    clearTimeout(known?.graceTimer);
    known?.session.keepEngine();
    if (known?.connection) {
      this.options.log(`${known.connection.address} replaced by ${connection.address}`);
      known.connection.close(CLOSE_CODES.replaced, 'opened elsewhere');
    }
    this.options.log(`${connection.address} ${this.attachOutcome(known)}`);
    const browser = known ?? this.addBrowser(token);
    browser.connection = connection;
    this.browserOf.set(connection, browser);
    const { profiles } = this.options;
    const engines = profiles
      .filter((p) => !p.analysis)
      .map(({ id, name, levels, elo }) => ({
        id,
        name,
        ...(levels && { levels: true as const }),
        ...(elo !== undefined && { fixed: true as const }),
      }));
    const game = browser.session.state;
    const hasGame = game !== undefined;
    const analysis = profiles.some((p) => p.analysis) && { analysis: true as const };
    connection.send({ type: 'hello', engines, hasGame, ...analysis });
    if (game) connection.send({ type: 'game', game });
    const search = browser.session.search;
    if (search) connection.send({ type: 'search', ...search });
    const transcript = browser.session.takeTranscript();
    if (transcript) connection.send({ type: 'transcript', lines: transcript, reset: true });
    browser.session.resume();
  }

  /** Messages from a connection that has been replaced are dropped. */
  receive(connection: Connection, msg: ClientMessage): void {
    const browser = this.browserOf.get(connection);
    if (browser?.connection !== connection) return;
    if (msg.type === 'new-game') return void browser.session.newGame(msg);
    if (msg.type === 'takeback') return browser.session.takeBack();
    if (msg.type === 'resign') return browser.session.resign();
    if (msg.type === 'hint') return browser.session.hint();
    if (msg.type === 'analyse') return browser.session.analyse(msg.ply, msg.line);
    if (msg.type === 'analyse-stop') return browser.session.stopAnalysis();
    browser.session.move(msg.uci);
  }

  detach(connection: Connection): void {
    const browser = this.browserOf.get(connection);
    if (browser?.connection !== connection) return;
    browser.connection = undefined;
    // Nobody is watching it, and a restart costs little.
    browser.session.stopAnalysis();
    const { address } = connection;
    this.options.log(
      `${address} socket closed, grace period of ${this.options.graceMs} ms started`,
    );
    browser.graceTimer = setTimeout(() => this.expire(browser, address), this.options.graceMs);
  }

  /** Stops every engine. The games stay saved. */
  async release(): Promise<void> {
    const browsers = [...this.browsers.values()];
    this.browsers.clear();
    await Promise.all(
      browsers.map((browser) => {
        clearTimeout(browser.graceTimer);
        // A socket still closing must not start an engine that nothing would stop.
        browser.connection = undefined;
        return browser.session.close();
      }),
    );
  }

  private addBrowser(token: string): Browser {
    const browser: Browser = {
      token,
      session: new GameSession({
        profiles: this.options.profiles,
        slots: this.slots,
        send: (msg) => browser.connection?.send(msg),
        save: (game) => this.options.savedGames.save(token, game),
        refused: (reason) => this.options.log(`${browser.connection?.address} refused: ${reason}`),
        timeouts: this.options.timeouts,
        analysisIdleMs: this.options.graceMs,
        log: this.options.log,
      }),
    };
    this.browsers.set(token, browser);
    return browser;
  }

  private attachOutcome(browser?: Browser): string {
    if (!browser) return 'connected, no game started';
    return browser.session.state ? 'reconnected, resumed the game' : 'reconnected, no game started';
  }

  /** Stops this browser's engine alone; a browser with no game holds nothing, so is dropped. */
  private expire(browser: Browser, address: string): void {
    if (!browser.session.state) {
      this.options.log(`${address} grace period ran out, no game to hold`);
      this.browsers.delete(browser.token);
      return;
    }
    const stopped = browser.session.stopEngineWhenIdle();
    const engine = stopped ? 'engine stopped' : 'engine stops once idle';
    this.options.log(`${address} grace period ran out, ${engine}, game held`);
  }
}
