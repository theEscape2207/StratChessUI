import type { FastifyInstance } from 'fastify';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { WebSocket } from 'ws';
import {
  CLOSE_CODES,
  legalMoves,
  MAX_LINE_PLIES,
  START_FEN,
  type ClientMessage,
  type GamePhase,
  type SearchLimit,
  type ServerMessage,
} from '@stratchess-ui/shared';
import { buildApp, type AppOptions } from './app.ts';
import { Controller } from './game/controller.ts';
import { KEPT_LINE_FINALS } from './game/review-analysis.ts';
import { diskGameFile, memoryGameFile, SavedGames } from './game/saved-games.ts';
import { memoryStore, Pairings, type PairingStore } from './pairing.ts';
import { UciEngine } from './uci/engine.ts';
import { fakeAnalysisProfile, fakeProfile } from './uci/fake-profile.ts';

const CODE = '123456';
const ADDRESS = '192.0.2.1';
const OTHER_ADDRESS = '192.0.2.2';

let app: FastifyInstance;
afterEach(async () => {
  await app?.close();
  vi.restoreAllMocks();
});

/** An app whose pairing code is CODE, with the store exposed so a test can revoke a token. */
async function build(options: Partial<AppOptions> = {}) {
  const store: PairingStore = memoryStore();
  const pairings = new Pairings({ store, announce: () => {}, fixedCode: CODE });
  app = await buildApp({ port: 0, profiles: [fakeProfile('legal')], pairings, ...options });
  await app.ready();
  return store;
}

async function pair(code = CODE) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: { host: 'localhost' },
    payload: { code },
  });
  return { status: res.statusCode, token: (res.json() as { token?: string }).token };
}

async function pairedToken() {
  return (await pair()).token!;
}

/**
 * Connects and buffers every message from the first, which the server sends on open. Transcript
 * messages are read apart from the rest, which they would otherwise interleave unpredictably.
 */
async function connect(app: FastifyInstance, token?: string, remoteAddress = ADDRESS) {
  const queue: ServerMessage[] = [];
  /** Every message so far, transcript included, whether or not a test has taken it. */
  const seen: ServerMessage[] = [];
  let wake = () => {};
  const onMessage = (data: Buffer) => {
    const msg = JSON.parse(data.toString()) as ServerMessage;
    queue.push(msg);
    seen.push(msg);
    wake();
  };
  const take = async (match: (msg: ServerMessage) => boolean): Promise<ServerMessage> => {
    for (;;) {
      const index = queue.findIndex(match);
      if (index >= 0) return queue.splice(index, 1)[0]!;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  };
  let onClose: (code: number) => void;
  const closed = new Promise<number>((resolve) => (onClose = resolve));
  const ws: WebSocket = await app.injectWS(
    token === undefined ? '/ws' : `/ws?token=${token}`,
    // `injectWS` builds a request with no socket of its own, which would leave `request.ip` undefined.
    { headers: { host: 'localhost' }, socket: { remoteAddress } } as object,
    {
      onInit: (socket) => {
        socket.on('message', onMessage);
        socket.on('close', (code) => onClose(code));
      },
    },
  );
  const next = () => take((msg) => msg.type !== 'transcript');
  const transcript = () => take((msg) => msg.type === 'transcript');
  /** The next game state the human can move in. */
  const yourMove = async () => {
    for (;;) {
      const msg = await next();
      if (msg.type === 'game' && msg.game.phase === 'human') return msg.game;
    }
  };
  const send = (msg: object) => ws.send(JSON.stringify(msg));
  return { ws, next, transcript, yourMove, closed, seen, send };
}

const NEW_GAME = { type: 'new-game', humanColor: 'white', engineId: 'fake', limit: { depth: 1 } };

type Client = Awaited<ReturnType<typeof connect>>;

/** A newly paired browser with a game started, its turn to move. */
async function browserInGame(remoteAddress = ADDRESS): Promise<Client> {
  const client = await connect(app, await pairedToken(), remoteAddress);
  client.send(NEW_GAME);
  await client.yourMove();
  return client;
}

/** Plays a move, expecting the given reply from that browser's engine. */
async function playAndExpect(client: Client, uci: string, reply: string) {
  client.send({ type: 'move', uci });
  expect(await client.yourMove()).toMatchObject({ lastMove: reply });
}

function engineLimitError(limit: number) {
  return { type: 'error', reason: `limit of ${limit} engines reached, try again later` };
}

/** Sends `request` until an engine has exited and freed a slot, the server refusing it till then. */
async function sendOnceSlotFree(client: Client, request: object, phase: GamePhase, limit: number) {
  for (;;) {
    client.send(request);
    const msg = await untilGameOrError(client, phase);
    if (msg.type === 'game') return msg;
    expect(msg).toEqual(engineLimitError(limit));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function startOnceSlotFree(client: Client, limit: number) {
  return sendOnceSlotFree(client, NEW_GAME, 'starting', limit);
}

/** The next error, or the next game state in `phase`. */
async function untilGameOrError(client: Client, phase: GamePhase) {
  for (;;) {
    const msg = await client.next();
    if (msg.type === 'error' || (msg.type === 'game' && msg.game.phase === phase)) return msg;
  }
}

/** The engines started so far, through a spy on `UciEngine.start`. */
function startedEngines(start: MockInstance<typeof UciEngine.start>) {
  return Promise.all(start.mock.results.map((result) => result.value as Promise<UciEngine>));
}

/** A paired browser in a game on `limit`, its turn to move, with its token for reconnecting. */
async function tokenInGame(limit: SearchLimit, fen?: string) {
  const token = await pairedToken();
  const client = await connect(app, token);
  client.send({ ...NEW_GAME, limit, fen });
  await client.yourMove();
  return { token, client };
}

/** Plays `uci` and drops the socket while the engine is searching its reply. */
async function moveAndLeave(client: Client, uci: string) {
  client.send({ type: 'move', uci });
  expect(await untilGameOrError(client, 'thinking')).toMatchObject({ type: 'game' });
  client.ws.terminate();
}

/** Connects again, past `hello`, returning the game state it is sent. */
async function reconnect(token: string) {
  const client = await connect(app, token);
  expect(await client.next()).toMatchObject({ type: 'hello' });
  const msg = await client.next();
  if (msg.type !== 'game') throw new Error(`expected a game, got ${msg.type}`);
  return { client, game: msg.game };
}

/** Waits out a search on SLOW_LIMIT, and the process exiting after it. */
function engineStopped(engine: UciEngine) {
  return vi.waitFor(() => expect(engine.alive).toBe(false), { timeout: 5000 });
}

/** Longer than the grace periods below, so a test can act while the engine is still searching. */
const SLOW_LIMIT = { movetimeMs: 500 };
/** Black's first legal move is Ra1, which mates, once White has made any quiet move. */
const BACK_RANK_FEN = 'r6k/8/8/8/8/1P6/5PPP/6K1 w - - 0 1';
/** White mates with Ra8. */
const MATE_IN_ONE_FEN = '7k/5ppp/8/8/8/8/8/R5K1 w - - 0 1';

describe('server', () => {
  it('answers on localhost', async () => {
    app = await buildApp({ port: 0 });
    const res = await app.inject({ url: '/api/health', headers: { host: 'localhost:8080' } });
    expect(res.statusCode).toBe(200);
  });

  it('rejects an unknown Host', async () => {
    app = await buildApp({ port: 0 });
    const res = await app.inject({ url: '/api/health', headers: { host: 'evil.example' } });
    expect(res.statusCode).toBe(421);
  });

  it('rejects a request from another site', async () => {
    await build();
    const res = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host: 'localhost', origin: 'http://evil.example' },
      payload: { code: CODE },
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toBe('origin not allowed');
    const sandboxed = await app.inject({
      url: '/api/health',
      headers: { host: 'localhost', origin: 'null' },
    });
    expect(sandboxed.statusCode).toBe(403);
  });

  it('offers its engines, saying which play levels, and plays a game over the socket', async () => {
    const play = { ...fakeProfile('legal'), id: 'play', name: 'Play', levels: true };
    await build({ profiles: [fakeProfile('legal'), play] });
    const { ws, next, yourMove } = await connect(app, await pairedToken());
    expect(await next()).toEqual({
      type: 'hello',
      engines: [
        { id: 'fake', name: 'StratChess (fake)' },
        { id: 'play', name: 'Play', levels: true },
      ],
      hasGame: false,
    });

    ws.send(JSON.stringify({ type: 'move', uci: '{' }));
    expect(await next()).toEqual({ type: 'error', reason: 'no game in progress' });
    ws.send(JSON.stringify({ type: 'new-game', humanColor: 'white', engineId: 'fake' }));
    expect(await next()).toEqual({ type: 'error', reason: 'malformed message' });

    const limit = { movetimeMs: 100 };
    ws.send(JSON.stringify({ type: 'new-game', humanColor: 'white', engineId: 'fake', limit }));
    expect(await next()).toMatchObject({ type: 'game', game: { phase: 'starting', limit } });
    expect(await next()).toMatchObject({ type: 'game', game: { phase: 'human' } });
    ws.send(JSON.stringify({ type: 'move', uci: 'e2e4' }));
    expect(await next()).toMatchObject({ game: { phase: 'thinking', lastMove: 'e2e4' } });
    expect(await next()).toMatchObject({ type: 'search', info: { depth: 1 } });
    expect(await yourMove()).toMatchObject({ lastMove: 'a7a5' });
    ws.terminate();
  });

  it('pairs only with the code', async () => {
    await build();
    expect(await pair('654321')).toEqual({ status: 403, token: undefined });
    const { status, token } = await pair();
    expect(status).toBe(200);
    expect(token).toMatch(/^[\w-]{43}$/);
  });

  it('refuses a socket without a paired token', async () => {
    const store = await build();
    expect(await (await connect(app)).closed).toBe(CLOSE_CODES.notPaired);
    expect(await (await connect(app, 'guess')).closed).toBe(CLOSE_CODES.notPaired);

    const token = await pairedToken();
    store.save(store.load().filter((p) => p.token !== token));
    expect(await (await connect(app, token)).closed).toBe(CLOSE_CODES.notPaired);
  });

  it('plays two browsers at once with separate engines, keeping their games apart', async () => {
    await build();
    const start = vi.spyOn(UciEngine, 'start');
    const white = await browserInGame();
    const black = await connect(app, await pairedToken());
    black.send({ ...NEW_GAME, humanColor: 'black' });
    await black.yourMove();
    expect(start).toHaveBeenCalledTimes(2);
    const [one, two] = await startedEngines(start);
    expect(one).not.toBe(two);

    await playAndExpect(white, 'e2e4', 'a7a5');
    await playAndExpect(black, 'd7d5', 'a1b1');
    await playAndExpect(white, 'd2d4', 'a5a4');

    const games = (client: Client) => client.seen.flatMap((m) => (m.type === 'game' ? m.game : []));
    expect(games(white).every((game) => game.humanColor === 'white')).toBe(true);
    expect(games(black).every((game) => game.humanColor === 'black')).toBe(true);
    expect(games(white).at(-1)!.moves).toEqual(['e2e4', 'a7a5', 'd2d4', 'a5a4']);
    expect(games(black).at(-1)!.moves).toEqual(['b1a3', 'd7d5', 'a1b1']);
  });

  it("leaves one browser's game alone when another's grace period runs out", async () => {
    await build({ graceMs: 50 });
    const start = vi.spyOn(UciEngine, 'start');
    const leaver = await browserInGame();
    const stayer = await browserInGame();
    const [gone, kept] = await startedEngines(start);
    leaver.ws.terminate();

    await engineStopped(gone!);
    expect(kept!.alive).toBe(true);
    await playAndExpect(stayer, 'e2e4', 'a7a5');
  });

  it("leaves one browser's game alone when another's engine fails", async () => {
    await build();
    const failing = await connect(app, await pairedToken());
    const fine = await browserInGame();
    // The fake crashes on its first search of this position.
    const fen = '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1';
    failing.send({ ...NEW_GAME, humanColor: 'black', fen });
    expect(await untilGameOrError(failing, 'over')).toMatchObject({
      game: { reason: expect.stringContaining('failed') as string },
    });
    await playAndExpect(fine, 'e2e4', 'a7a5');
  });

  it('stops every engine when the server shuts down', async () => {
    await build();
    const start = vi.spyOn(UciEngine, 'start');
    await browserInGame();
    await browserInGame();
    const engines = await startedEngines(start);
    expect(engines.map((engine) => engine.alive)).toEqual([true, true]);

    await app.close();
    expect(engines.map((engine) => engine.alive)).toEqual([false, false]);
  });

  it('refuses a new game at the limit of 4 engines, leaving the current game as it was', async () => {
    await build();
    const start = vi.spyOn(UciEngine, 'start');
    const playing = await browserInGame();
    await playAndExpect(playing, 'e2e4', 'a7a5');
    for (let i = 0; i < 3; i++) await browserInGame();
    const fifth = await connect(app, await pairedToken());
    expect(await fifth.next()).toMatchObject({ type: 'hello' });

    fifth.send(NEW_GAME);
    expect(await fifth.next()).toEqual(engineLimitError(4));
    playing.send(NEW_GAME);
    // The browser blanks its game on asking for a new one, so the game comes back, then the reason.
    expect(await playing.next()).toMatchObject({
      type: 'game',
      game: { phase: 'human', moves: ['e2e4', 'a7a5'] },
    });
    expect(await playing.next()).toMatchObject({ type: 'search' });
    expect(await playing.next()).toEqual(engineLimitError(4));
    expect(start).toHaveBeenCalledTimes(4);

    await playAndExpect(playing, 'd2d4', 'a5a4');
  });

  it('starts no engine for a message that arrives after shutdown', async () => {
    const start = vi.spyOn(UciEngine, 'start');
    const controller = new Controller({
      profiles: [fakeProfile('legal')],
      graceMs: 60_000,
      engineLimit: 1,
      savedGames: new SavedGames({ file: memoryGameFile(), isPaired: () => true, log: () => {} }),
      log: () => {},
    });
    const connection = { address: ADDRESS, send: () => {}, close: () => {} };
    controller.attach('token', connection);
    await controller.release();

    controller.receive(connection, NEW_GAME as ClientMessage);
    expect(start).not.toHaveBeenCalled();
  });

  it('starts no engine, so needs no slot, for a game that is already over', async () => {
    await build({ engineLimit: 1 });
    await browserInGame();
    const other = await connect(app, await pairedToken());
    other.send({ ...NEW_GAME, fen: '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1' });
    expect(await other.next()).toMatchObject({ type: 'hello' });
    expect(await other.next()).toMatchObject({ type: 'game', game: { phase: 'starting' } });
    expect(await other.next()).toMatchObject({ type: 'game', game: { phase: 'over' } });
  });

  it('holds a slot until the engine has exited, not just been told to quit', async () => {
    await build({
      engineLimit: 1,
      graceMs: 20,
      profiles: [fakeProfile('ignore-quit')],
      engineTimeouts: { stopGraceMs: 1000 },
    });
    const start = vi.spyOn(UciEngine, 'start');
    const quit = vi.spyOn(UciEngine.prototype, 'quit');
    const leaver = await browserInGame();
    const engine = (await start.mock.results[0]!.value) as UciEngine;
    const waiting = await connect(app, await pairedToken());
    expect(await waiting.next()).toMatchObject({ type: 'hello' });
    leaver.ws.terminate();
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());

    expect(engine.alive).toBe(true);
    waiting.send(NEW_GAME);
    expect(await waiting.next()).toEqual(engineLimitError(1));

    expect(await startOnceSlotFree(waiting, 1)).toMatchObject({ game: { phase: 'starting' } });
    expect(engine.alive).toBe(false);
  });

  it.each([
    ['cannot be found', { executable: 'no-such-engine-executable' }],
    // Node's `spawn` throws for this rather than emitting 'error'.
    ['cannot be spawned at all', { executable: 'bad\0name' }],
    ['never finishes its handshake', fakeProfile('no-uciok')],
  ])('frees the slot of an engine that %s', async (_name, broken) => {
    await build({
      engineLimit: 1,
      // The working engine started afterwards gets this limit too, and a cold Node spawn is slow.
      engineTimeouts: { handshakeMs: 2000 },
      profiles: [fakeProfile('legal'), { ...fakeProfile('legal'), ...broken, id: 'broken' }],
    });
    const client = await connect(app, await pairedToken());
    expect(await client.next()).toMatchObject({ type: 'hello' });
    client.send({ ...NEW_GAME, engineId: 'broken' });
    expect(await untilGameOrError(client, 'over')).toMatchObject({ type: 'game' });
    expect(await startOnceSlotFree(client, 1)).toMatchObject({ game: { phase: 'starting' } });
    expect(await client.yourMove()).toMatchObject({ phase: 'human' });
  });

  it('hands the game to the same browser on a new socket, closing the old one', async () => {
    await build();
    const token = await pairedToken();
    const first = await connect(app, token);
    first.ws.send(JSON.stringify({ ...NEW_GAME, humanColor: 'black' }));
    await first.yourMove();

    const second = await connect(app, token);
    expect(await first.closed).toBe(CLOSE_CODES.replaced);
    expect(await second.next()).toMatchObject({ type: 'hello', hasGame: true });
    expect(await second.next()).toMatchObject({ game: { phase: 'human' } });
    // The engine's last line about its opening move, still shown on the new socket.
    expect(await second.next()).toEqual({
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
    // The whole transcript so far, replacing whatever the browser showed.
    expect(await second.transcript()).toMatchObject({
      reset: true,
      lines: expect.arrayContaining([
        { dir: 'sent', text: 'uci' },
        { dir: 'received', text: 'bestmove b1a3' },
      ]),
    });
  });

  it('resumes the game when the browser reconnects within the grace period', async () => {
    await build();
    const token = await pairedToken();
    const first = await connect(app, token);
    first.ws.send(JSON.stringify(NEW_GAME));
    await first.yourMove();
    first.ws.send(JSON.stringify({ type: 'move', uci: 'e2e4' }));
    expect(await first.next()).toMatchObject({ game: { phase: 'thinking' } });
    const detach = vi.spyOn(Controller.prototype, 'detach');
    first.ws.terminate();
    // Reconnecting before the server has seen the drop would test a replacement instead.
    await vi.waitFor(() => expect(detach).toHaveBeenCalled());

    const again = await connect(app, token);
    expect(await again.next()).toMatchObject({ type: 'hello' });
    const resumed = await again.next();
    expect(resumed).toMatchObject({ type: 'game', game: { limit: { depth: 1 } } });
    // The engine may answer before or after the reconnect; either way the game carries on.
    const answered =
      resumed.type === 'game' && resumed.game.phase === 'human'
        ? resumed.game
        : await again.yourMove();
    expect(answered).toMatchObject({ lastMove: 'a7a5' });
    again.ws.send(JSON.stringify({ type: 'move', uci: 'd2d4' }));
    expect(await again.yourMove()).toMatchObject({ lastMove: 'a5a4' });
  });

  it('holds the game past the grace period, restarting the engine for the next move', async () => {
    await build({ graceMs: 20 });
    const start = vi.spyOn(UciEngine, 'start');
    const { token, client } = await tokenInGame({ depth: 1 });
    await playAndExpect(client, 'e2e4', 'a7a5');
    const [stopped] = await startedEngines(start);
    client.ws.terminate();
    await engineStopped(stopped!);

    const { client: again, game } = await reconnect(token);
    expect(game).toMatchObject({ phase: 'human', moves: ['e2e4', 'a7a5'] });
    await playAndExpect(again, 'd2d4', 'a5a4');
    expect(start).toHaveBeenCalledTimes(2);
    const [, restarted] = await startedEngines(start);
    expect(restarted!.alive).toBe(true);
  });

  it('sends a reconnecting browser its verdicts, and judges on once the engine restarts', async () => {
    const judged = fakeProfile('scored', {}, ['--loss=e2e4:200,d2d4:70']);
    await build({ graceMs: 20, profiles: [judged] });
    const start = vi.spyOn(UciEngine, 'start');
    const token = await pairedToken();
    const client = await connect(app, token);
    client.send({ ...NEW_GAME, analysis: true });
    await client.yourMove();
    client.send({ type: 'move', uci: 'e2e4' });
    expect(await client.yourMove()).toMatchObject({ verdicts: ['blunder', null] });
    const [stopped] = await startedEngines(start);
    client.ws.terminate();
    await engineStopped(stopped!);

    const { client: again, game } = await reconnect(token);
    expect(game).toMatchObject({ analysis: true, verdicts: ['blunder', null] });
    again.send({ type: 'move', uci: 'd2d4' });
    expect(await again.yourMove()).toMatchObject({
      verdicts: ['blunder', null, 'mistake', null],
    });
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('forgets a browser with no game when its grace period runs out', async () => {
    const lines: string[] = [];
    await build({ graceMs: 20, log: (text) => lines.push(text) });
    const token = await pairedToken();
    (await connect(app, token)).ws.terminate();
    await vi.waitFor(() => expect(lines.join()).toContain('no game to hold'));

    await connect(app, token);
    await vi.waitFor(() => expect(lines.join()).toContain('connected, no game started'));
    expect(lines.join()).not.toContain('reconnected');
  });

  it('lets a search finish when the grace period runs out during it, then stops the engine', async () => {
    await build({ graceMs: 20 });
    const start = vi.spyOn(UciEngine, 'start');
    const { token, client } = await tokenInGame(SLOW_LIMIT);
    const [engine] = await startedEngines(start);
    await moveAndLeave(client, 'e2e4');
    await engineStopped(engine!);

    const { client: again, game } = await reconnect(token);
    expect(game).toMatchObject({ phase: 'human', moves: ['e2e4', 'a7a5'] });
    await playAndExpect(again, 'd2d4', 'a5a4');
  });

  it('keeps the engine when the browser reconnects during that search', async () => {
    const lines: string[] = [];
    await build({ graceMs: 20, log: (text) => lines.push(text) });
    const start = vi.spyOn(UciEngine, 'start');
    const { token, client } = await tokenInGame(SLOW_LIMIT);
    await moveAndLeave(client, 'e2e4');
    await vi.waitFor(() => expect(lines.join()).toContain('grace period ran out'));

    const { client: again } = await reconnect(token);
    expect(await again.yourMove()).toMatchObject({ lastMove: 'a7a5' });
    await playAndExpect(again, 'd2d4', 'a5a4');
    expect(start).toHaveBeenCalledOnce();
    const [engine] = await startedEngines(start);
    expect(engine!.alive).toBe(true);
  });

  it('shows the result of a game the engine finished while the browser was away', async () => {
    await build({ graceMs: 20 });
    const start = vi.spyOn(UciEngine, 'start');
    const { token, client } = await tokenInGame(SLOW_LIMIT, BACK_RANK_FEN);
    const [engine] = await startedEngines(start);
    await moveAndLeave(client, 'b3b4');
    await engineStopped(engine!);

    const { game } = await reconnect(token);
    expect(game).toMatchObject({
      phase: 'over',
      result: 'black',
      termination: 'checkmate',
      lastMove: 'a8a1',
    });
  });

  it('ends the game with a reason when a restart fails', async () => {
    const profile = fakeProfile('legal');
    await build({ graceMs: 20, engineLimit: 1, profiles: [profile] });
    const start = vi.spyOn(UciEngine, 'start');
    const { token, client } = await tokenInGame({ depth: 1 });
    const [engine] = await startedEngines(start);
    client.ws.terminate();
    await engineStopped(engine!);
    const executable = profile.executable;
    profile.executable = 'no-such-engine-executable';

    const { client: again } = await reconnect(token);
    again.send({ type: 'move', uci: 'e2e4' });
    expect(await untilGameOrError(again, 'over')).toMatchObject({
      game: { reason: expect.stringContaining('failed') as string, moves: ['e2e4'] },
    });

    // The failed start gave its slot back.
    profile.executable = executable;
    expect(await startOnceSlotFree(again, 1)).toMatchObject({ game: { phase: 'starting' } });
    expect(await again.yourMove()).toMatchObject({ phase: 'human' });
  });

  describe('at the engine limit, with the engine stopped', () => {
    /** A browser whose engine has stopped, and another now holding the only slot. */
    async function heldAndBlocked(fen?: string) {
      await build({ graceMs: 20, engineLimit: 1 });
      const start = vi.spyOn(UciEngine, 'start');
      const { token, client } = await tokenInGame({ depth: 1 }, fen);
      const [stopped] = await startedEngines(start);
      client.ws.terminate();
      await engineStopped(stopped!);
      const blocker = await connect(app, await pairedToken());
      expect(await startOnceSlotFree(blocker, 1)).toMatchObject({ game: { phase: 'starting' } });
      await blocker.yourMove();
      const { client: held } = await reconnect(token);
      return { held, blocker };
    }

    it('refuses a move needing a restart without applying it, and takes it once a slot is free', async () => {
      const { held, blocker } = await heldAndBlocked();
      held.send({ type: 'move', uci: 'e2e4' });
      // The browser has moved the piece already, so the game comes back, then the reason.
      expect(await held.next()).toMatchObject({
        type: 'game',
        game: { phase: 'human', moves: [] },
      });
      expect(await held.next()).toEqual(engineLimitError(1));

      blocker.ws.terminate();
      await sendOnceSlotFree(held, { type: 'move', uci: 'e2e4' }, 'thinking', 1);
      expect(await held.yourMove()).toMatchObject({ moves: ['e2e4', 'a7a5'] });
    });

    it('still takes a move that ends the game, which needs no engine', async () => {
      const { held } = await heldAndBlocked(MATE_IN_ONE_FEN);
      held.send({ type: 'move', uci: 'a1a8' });
      expect(await untilGameOrError(held, 'over')).toMatchObject({
        type: 'game',
        game: { result: 'white', termination: 'checkmate' },
      });
    });
  });
});

describe('review analysis', () => {
  /** A finished game: 1.e4 a5, then resigned. */
  async function finishedGame() {
    const client = await browserInGame();
    await playAndExpect(client, 'e2e4', 'a7a5');
    client.send({ type: 'resign' });
    const over = await untilGameOrError(client, 'over');
    if (over.type !== 'game') throw new Error(`expected the game, got ${over.reason}`);
    return { client, game: over.game };
  }

  /** The analysis messages for `ply`, or a side line from there, up to the final line. */
  async function analysed(client: Client, ply: number, line?: string[]) {
    client.send({ type: 'analyse', ply, line });
    const lines = [];
    for (;;) {
      const msg = await client.next();
      if (msg.type === 'error') throw new Error(msg.reason);
      if (msg.type !== 'analysis') continue;
      expect(msg.ply).toBe(ply);
      lines.push(msg);
      if (msg.done) return lines;
    }
  }

  /** Asks for `ply` until a slot is free for the analysis engine, as `sendOnceSlotFree` does. */
  async function analysedOnceSlotFree(client: Client, ply: number, limit: number) {
    for (;;) {
      try {
        return await analysed(client, ply);
      } catch (error) {
        expect((error as Error).message).toBe(engineLimitError(limit).reason);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  }

  /** The analysis engines started so far. */
  async function analysisEngines(start: MockInstance<typeof UciEngine.start>) {
    const engines = await startedEngines(start);
    return engines.filter((engine) => engine.profile.analysis);
  }

  const goCount = (engine: UciEngine) =>
    engine.transcript().filter((line) => line.startsWith('> go ')).length;

  it('is offered by hello, but not as an opponent', async () => {
    await build({ profiles: [fakeProfile('legal'), fakeAnalysisProfile()] });
    const client = await connect(app, await pairedToken());
    expect(await client.next()).toEqual({
      type: 'hello',
      engines: [{ id: 'fake', name: 'StratChess (fake)' }],
      hasGame: false,
      analysis: true,
    });
    client.send({ ...NEW_GAME, engineId: 'fake-analysis' });
    expect(await client.next()).toEqual({ type: 'error', reason: 'unknown engine: fake-analysis' });
  });

  it("streams a finished game's position, then its final line", async () => {
    await build({ profiles: [fakeProfile('legal'), fakeAnalysisProfile()] });
    const { client, game } = await finishedGame();
    const lines = await analysed(client, 2);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.at(-2)).toEqual({
      type: 'analysis',
      ply: 2,
      fen: game.fen,
      info: expect.objectContaining({ depth: 1, score: { cp: 0 } }) as object,
    });
    expect(lines.at(-1)).toMatchObject({ ply: 2, fen: game.fen, done: true, info: { depth: 1 } });
    expect(lines.at(-1)!.info.pv![0]).toBe('Na3');
  });

  it('is refused during play, starting no engine, and for a ply past the game', async () => {
    await build({ profiles: [fakeProfile('legal'), fakeAnalysisProfile()] });
    const start = vi.spyOn(UciEngine, 'start');
    const playing = await browserInGame();
    playing.send({ type: 'analyse', ply: 0 });
    expect(await playing.next()).toEqual({ type: 'error', reason: 'the game is not over' });
    expect(start).toHaveBeenCalledOnce();

    const { client } = await finishedGame();
    client.send({ type: 'analyse', ply: 3 });
    expect(await client.next()).toEqual({ type: 'error', reason: 'no position after 3 moves' });
  });

  it('is refused on a server with no analysis profile', async () => {
    await build();
    const { client } = await finishedGame();
    client.send({ type: 'analyse', ply: 0 });
    expect(await client.next()).toEqual({
      type: 'error',
      reason: 'no analysis engine on this server',
    });
  });

  it('drops a search superseded by a step, sending nothing more of it', async () => {
    // Every position after 1.e4 is searched until `stop`.
    await build({ profiles: [fakeProfile('legal'), fakeAnalysisProfile(['--hold=e2e4'])] });
    const start = vi.spyOn(UciEngine, 'start');
    const { client } = await finishedGame();
    client.send({ type: 'analyse', ply: 2 });
    await vi.waitFor(async () => expect(goCount((await analysisEngines(start))[0]!)).toBe(1));

    expect(await analysed(client, 0)).toContainEqual(expect.objectContaining({ done: true }));
    const plies = client.seen.flatMap((msg) => (msg.type === 'analysis' ? [msg.ply] : []));
    expect(plies.every((ply) => ply === 0)).toBe(true);
    expect(await analysisEngines(start)).toHaveLength(1);
  });

  it("drops a superseded search's throttled lines rather than sending them", async () => {
    // `legal` sends three lines at once, two of them held back by the throttle, then waits 8 s.
    const analysis = { ...fakeAnalysisProfile(), args: fakeProfile('legal').args };
    await build({ profiles: [fakeProfile('legal'), analysis] });
    const { client } = await finishedGame();
    client.send({ type: 'analyse', ply: 2 });
    for (let msg = await client.next(); msg.type !== 'analysis'; msg = await client.next());
    const before = client.seen.length;

    client.send({ type: 'analyse', ply: 0 });
    for (let msg = await client.next(); msg.type !== 'analysis'; msg = await client.next());
    // Past the throttle's interval, so a line it held would have gone out.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const plies = client.seen
      .slice(before)
      .flatMap((msg) => (msg.type === 'analysis' ? [msg.ply] : []));
    expect(plies.length).toBeGreaterThan(0);
    expect(plies.every((ply) => ply === 0)).toBe(true);
  });

  it('answers a ply searched before at once, from what it found', async () => {
    await build({ profiles: [fakeProfile('legal'), fakeAnalysisProfile()] });
    const start = vi.spyOn(UciEngine, 'start');
    const { client } = await finishedGame();
    const first = (await analysed(client, 2)).at(-1);
    await analysed(client, 1);

    expect(await analysed(client, 2)).toEqual([first]);
    const [engine] = await analysisEngines(start);
    expect(goCount(engine!)).toBe(2);
  });

  it('answers a position with no legal moves at once, starting no engine', async () => {
    await build({ profiles: [fakeProfile('legal'), fakeAnalysisProfile()] });
    const start = vi.spyOn(UciEngine, 'start');
    const { client } = await tokenInGame({ depth: 1 }, MATE_IN_ONE_FEN);
    client.send({ type: 'move', uci: 'a1a8' });
    const over = await untilGameOrError(client, 'over');
    expect(over).toMatchObject({ game: { termination: 'checkmate' } });

    expect(await analysed(client, 1)).toEqual([
      {
        type: 'analysis',
        ply: 1,
        fen: (over as { game: { fen: string } }).game.fen,
        info: {},
        done: true,
      },
    ]);
    expect(start).toHaveBeenCalledOnce();
  });

  it.each([
    ['analyse-stop', 60_000, (client: Client) => client.send({ type: 'analyse-stop' })],
    ['the socket closing', 60_000, (client: Client) => client.ws.terminate()],
    ['the idle period running out', 200, () => {}],
  ])('frees its slot on %s', async (_name, graceMs, release) => {
    await build({
      engineLimit: 1,
      graceMs,
      profiles: [fakeProfile('legal'), fakeAnalysisProfile()],
    });
    const { client } = await finishedGame();
    await analysedOnceSlotFree(client, 0, 1);
    const other = await connect(app, await pairedToken());
    expect(await other.next()).toMatchObject({ type: 'hello' });
    release(client);
    expect(await startOnceSlotFree(other, 1)).toMatchObject({ game: { phase: 'starting' } });
  });

  it('restarts after a stop in the slot the stopped engine frees', async () => {
    await build({ engineLimit: 1, profiles: [fakeProfile('legal'), fakeAnalysisProfile()] });
    const { client } = await finishedGame();
    await analysedOnceSlotFree(client, 0, 1);
    client.send({ type: 'analyse-stop' });
    expect((await analysed(client, 1)).at(-1)).toMatchObject({ done: true });
  });

  it('restarts an engine that exited while idle, with no error', async () => {
    await build({ profiles: [fakeProfile('legal'), fakeAnalysisProfile()] });
    const start = vi.spyOn(UciEngine, 'start');
    const { client } = await finishedGame();
    await analysed(client, 0);
    const [engine] = await analysisEngines(start);
    engine!.kill();
    await engineStopped(engine!);
    expect((await analysed(client, 1)).at(-1)).toMatchObject({ done: true });
  });

  it('starts no analysis while its new game waits for the slot', async () => {
    await build({ engineLimit: 1, profiles: [fakeProfile('legal'), fakeAnalysisProfile()] });
    const { client } = await finishedGame();
    await analysedOnceSlotFree(client, 0, 1);
    client.send(NEW_GAME);
    client.send({ type: 'analyse', ply: 1 });
    expect(await untilGameOrError(client, 'starting')).toMatchObject({ type: 'game' });
  });

  it("frees its slot for the browser's own new game", async () => {
    await build({ engineLimit: 1, profiles: [fakeProfile('legal'), fakeAnalysisProfile()] });
    const { client } = await finishedGame();
    await analysedOnceSlotFree(client, 0, 1);
    client.send(NEW_GAME);
    expect(await untilGameOrError(client, 'starting')).toMatchObject({ type: 'game' });
  });

  describe('of a side line', () => {
    /** The `position` commands an engine was sent. */
    const positionsSent = (engine: UciEngine) =>
      engine.transcript().filter((line) => line.startsWith('> position '));

    async function buildWithAnalysis(args?: string[]) {
      await build({ profiles: [fakeProfile('legal'), fakeAnalysisProfile(args)] });
      return vi.spyOn(UciEngine, 'start');
    }

    it("searches its end after the game's moves up to where it leaves the game", async () => {
      const start = await buildWithAnalysis();
      const { client } = await finishedGame();
      const final = (await analysed(client, 1, ['e7e5', 'g1f3'])).at(-1)!;
      expect(final).toMatchObject({
        ply: 1,
        fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2',
        info: { depth: 1 },
      });
      const [engine] = await analysisEngines(start);
      expect(positionsSent(engine!)).toEqual([`> position fen ${START_FEN} moves e2e4 e7e5 g1f3`]);
    });

    it('sends the engine standard UCI for castling onto the rook, and promotes', async () => {
      const start = await buildWithAnalysis();
      const fen = '8/k3P3/8/8/8/8/8/4K2R w K - 0 1';
      const { client } = await tokenInGame({ depth: 1 }, fen);
      client.send({ type: 'resign' });
      await untilGameOrError(client, 'over');
      const final = (await analysed(client, 0, ['e1h1', 'a7a8', 'e7e8n'])).at(-1)!;
      expect(final.fen).toBe('k3N3/8/8/8/8/8/8/5RK1 b - - 0 2');
      const [engine] = await analysisEngines(start);
      expect(positionsSent(engine!)).toEqual([`> position fen ${fen} moves e1g1 a7a8 e7e8n`]);
    });

    it.each([
      ['an illegal move', ['e7e5', 'e1e3'], 'illegal move: e1e3'],
      ['a line break', ['e7e5', 'd2d4\n'], 'illegal move: d2d4\n'],
      ['too many moves', Array<string>(MAX_LINE_PLIES + 1).fill('e7e5'), 'malformed message'],
    ])('is refused with %s, starting no engine', async (_name, line, reason) => {
      const start = await buildWithAnalysis();
      const { client, game } = await finishedGame();
      client.send({ type: 'analyse', ply: 1, line });
      expect(await client.next()).toEqual({ type: 'error', reason });
      expect(await analysisEngines(start)).toHaveLength(0);

      expect((await analysed(client, 2)).at(-1)).toMatchObject({ fen: game.fen, done: true });
    });

    it('is refused during play, starting no engine', async () => {
      const start = await buildWithAnalysis();
      const client = await browserInGame();
      client.send({ type: 'analyse', ply: 0, line: ['e2e4'] });
      expect(await client.next()).toEqual({ type: 'error', reason: 'the game is not over' });
      expect(start).toHaveBeenCalledOnce();
    });

    it('supersedes the search of another from the same ply', async () => {
      const start = await buildWithAnalysis(['--hold=e7e5']);
      const { client } = await finishedGame();
      const { fen } = (await analysed(client, 1, ['c7c5'])).at(-1)!;
      expect(fen).toContain('/2p5/');
      const [engine] = await analysisEngines(start);
      client.send({ type: 'analyse', ply: 1, line: ['e7e5'] });
      await vi.waitFor(() => expect(goCount(engine!)).toBe(2));

      // From the kept result, so no new search is there to cancel the running one.
      expect(await analysed(client, 1, ['c7c5'])).toHaveLength(1);
      await vi.waitFor(() => expect(engine!.transcript().at(-1)).toMatch(/^< bestmove/));
      const fens = client.seen.flatMap((msg) => (msg.type === 'analysis' ? [msg.fen] : []));
      expect(new Set(fens)).toEqual(new Set([fen]));
    });

    it("keeps the newest results, apart from the game's own", async () => {
      await buildWithAnalysis();
      const { client } = await finishedGame();
      const search = vi.spyOn(UciEngine.prototype, 'search');
      const gameFinal = (await analysed(client, 1)).at(-1);
      const lines = legalMoves(START_FEN)
        .flatMap(({ uci, fen }) => legalMoves(fen).map((reply) => [uci, reply.uci]))
        .slice(0, KEPT_LINE_FINALS + 1);
      const finals = [];
      for (const line of lines) finals.push((await analysed(client, 0, line)).at(-1));
      expect(search).toHaveBeenCalledTimes(lines.length + 1);

      expect(await analysed(client, 0, lines[1])).toEqual([finals[1]]);
      expect(await analysed(client, 0, lines.at(-1))).toEqual([finals.at(-1)]);
      expect(await analysed(client, 1)).toEqual([gameFinal]);
      expect(search).toHaveBeenCalledTimes(lines.length + 1);

      await analysed(client, 0, lines[0]);
      expect(search).toHaveBeenCalledTimes(lines.length + 2);
    });

    it('tells apart two move orders to one position, and the same moves from another ply', async () => {
      await buildWithAnalysis();
      const { client } = await finishedGame();
      const search = vi.spyOn(UciEngine.prototype, 'search');
      await analysed(client, 0, ['g1f3', 'g8f6', 'b1c3']);
      await analysed(client, 0, ['b1c3', 'g8f6', 'g1f3']);
      await analysed(client, 0, ['d2d4']);
      await analysed(client, 2, ['d2d4']);
      expect(search).toHaveBeenCalledTimes(4);
    });

    it('answers one ending in mate at once, starting no engine', async () => {
      const start = await buildWithAnalysis();
      const { client } = await finishedGame();
      const mate = ['f2f3', 'e7e5', 'g2g4', 'd8h4'];
      expect(await analysed(client, 0, mate)).toEqual([
        {
          type: 'analysis',
          ply: 0,
          fen: 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3',
          info: {},
          done: true,
        },
      ]);
      expect(await analysisEngines(start)).toHaveLength(0);
    });

    it('leaves the finished game as it was', async () => {
      await buildWithAnalysis();
      const token = await pairedToken();
      const client = await connect(app, token);
      client.send(NEW_GAME);
      await client.yourMove();
      await playAndExpect(client, 'e2e4', 'a7a5');
      client.send({ type: 'resign' });
      const over = await untilGameOrError(client, 'over');
      await analysed(client, 1, ['e7e5', 'g1f3']);
      client.ws.terminate();
      expect((await reconnect(token)).game).toEqual((over as { game: object }).game);
    });
  });

  it('reports a failed analysis engine, leaving the game as it was, and restarts it', async () => {
    const analysis = fakeAnalysisProfile();
    const working = analysis.args;
    analysis.args = fakeProfile('crash-on-go').args;
    await build({ profiles: [fakeProfile('legal'), analysis] });
    const start = vi.spyOn(UciEngine, 'start');
    const { client } = await finishedGame();
    client.send({ type: 'analyse', ply: 1 });
    expect(await client.next()).toEqual({
      type: 'error',
      reason: 'analysis engine failed: engine exited (code 3)',
    });

    analysis.args = working;
    expect((await analysed(client, 1)).at(-1)).toMatchObject({ done: true });
    expect(await analysisEngines(start)).toHaveLength(2);
    expect(client.seen.filter((msg) => msg.type === 'game').at(-1)).toMatchObject({
      game: { phase: 'over', termination: 'resignation' },
    });
  });
});

describe('saved games', () => {
  /** Not the standard start, where the opening withholds praise. */
  const NO_OPENING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 2';
  const ANALYSED_GAME = { ...NEW_GAME, fen: NO_OPENING_FEN, analysis: true };
  const scoredFake = (...args: string[]) => fakeProfile('scored', {}, args);

  /** A server to stop and start again, keeping its pairings and its saved games. */
  function host(file = memoryGameFile()) {
    const store = memoryStore();
    const pairings = new Pairings({ store, announce: () => {}, fixedCode: CODE });
    const lines: string[] = [];
    const start = async (options: Partial<AppOptions> = {}) => {
      const log = (text: string) => lines.push(text);
      app = await buildApp({
        port: 0,
        profiles: [fakeProfile('legal')],
        pairings,
        gameFile: file,
        log,
        ...options,
      });
      await app.ready();
    };
    const restart = async (options?: Partial<AppOptions>) => {
      await app.close();
      await start(options);
    };
    return { file, store, lines, start, restart };
  }

  /** A newly paired browser that has asked for a game, with its token for reconnecting. */
  async function newBrowser(request: object = NEW_GAME) {
    const token = await pairedToken();
    const client = await connect(app, token);
    client.send(request);
    return { token, client };
  }

  async function nextGame(client: Client, phase: GamePhase) {
    const msg = await untilGameOrError(client, phase);
    if (msg.type !== 'game') throw new Error(msg.reason);
    return msg.game;
  }

  it('continues a game, its verdicts, hints and takeback intact, with no engine until a move', async () => {
    const { start, restart } = host();
    const profiles = [scoredFake('--loss=e2e4:200,d2d4:70')];
    await start({ profiles });
    const { token, client } = await newBrowser({ ...NEW_GAME, analysis: true });
    await client.yourMove();
    client.send({ type: 'move', uci: 'e2e4' });
    await client.yourMove();
    client.send({ type: 'hint' });
    const before = await client.yourMove();
    expect(before).toMatchObject({ verdicts: ['blunder', null], hintsLeft: 2 });
    expect(before.hint!.to).toBeUndefined();

    await restart({ profiles });
    const engines = vi.spyOn(UciEngine, 'start');
    const { client: again, game } = await reconnect(token);
    expect(game).toEqual(before);
    again.send({ type: 'hint' });
    expect(await again.yourMove()).toMatchObject({
      hint: { from: before.hint!.from, to: expect.any(String) as string },
      hintsLeft: 2,
    });
    again.send({ type: 'takeback' });
    expect(await again.yourMove()).toMatchObject({ moves: [], verdicts: [], hintsLeft: 2 });
    expect(engines).not.toHaveBeenCalled();

    again.send({ type: 'move', uci: 'd2d4' });
    expect(await again.yourMove()).toMatchObject({ verdicts: ['mistake', null] });
    expect(engines).toHaveBeenCalledOnce();
  });

  it('still withholds praise for a best move shown before the restart', async () => {
    const { start, restart } = host();
    const profiles = [scoredFake('--loss=e2e4:200')];
    await start({ profiles });
    const { token, client } = await newBrowser(ANALYSED_GAME);
    await client.yourMove();
    client.send({ type: 'move', uci: 'e2e4' });
    await client.yourMove();

    await restart({ profiles });
    const { client: again } = await reconnect(token);
    again.send({ type: 'takeback' });
    await again.yourMove();
    again.send({ type: 'move', uci: legalMoves(NO_OPENING_FEN)[0]!.uci });
    expect(await again.yourMove()).toMatchObject({ verdicts: [null, null] });
  });

  it('hints on a turn never searched before the restart, when a later one was', async () => {
    const { start, restart } = host();
    const profiles = [scoredFake()];
    await start({ profiles });
    const { token, client } = await newBrowser();
    await client.yourMove();
    client.send({ type: 'move', uci: 'e2e4' });
    await client.yourMove();
    client.send({ type: 'hint' });
    await client.yourMove();

    await restart({ profiles });
    const { client: again } = await reconnect(token);
    again.send({ type: 'takeback' });
    await again.yourMove();
    again.send({ type: 'hint' });
    const hinted = await nextGame(again, 'human');
    expect(hinted.hint).toBeDefined();
  });

  it('counts the turns a level surrendered before the restart towards resigning', async () => {
    const { file, start, restart } = host();
    const profiles = [{ ...scoredFake('--bias=1000'), levels: true }];
    const surrendered = () => /"surrenderedTurns":(\d+)/.exec(file.read()!)![1];
    await start({ profiles });
    const level = { type: 'new-game', humanColor: 'white', engineId: 'fake', level: 1 };
    const { token, client } = await newBrowser(level);
    await client.yourMove();
    client.send({ type: 'move', uci: 'e2e4' });
    await client.yourMove();
    expect(surrendered()).toBe('1');

    await restart({ profiles });
    const { client: again } = await reconnect(token);
    again.send({ type: 'move', uci: 'a2a3' });
    await again.yourMove();
    expect(surrendered()).toBe('2');
  });

  describe("during the engine's turn", () => {
    /** Restarts while the engine, given `args`, hangs in its turn after 1.e4. */
    async function cutShort(
      args: string[],
      request: object,
      until: (client: Client) => Promise<unknown>,
    ) {
      const { start, restart } = host();
      await start({ profiles: [scoredFake('--hold=e2e4', ...args)] });
      const { token, client } = await newBrowser(request);
      await client.yourMove();
      client.send({ type: 'move', uci: 'e2e4' });
      await until(client);
      await restart({ profiles: [scoredFake(...args)] });
      const engines = vi.spyOn(UciEngine, 'start');
      return { ...(await reconnect(token)), engines };
    }

    it('takes the turn up once the browser is back', async () => {
      const { client, game } = await cutShort([], NEW_GAME, (c) => nextGame(c, 'thinking'));
      expect(game).toMatchObject({ phase: 'thinking', moves: ['e2e4'] });
      expect((await client.yourMove()).moves).toHaveLength(2);
    });

    it('judges the move first, when it had not been', async () => {
      const args = ['--loss=e2e4:5', '--hold-depth=9'];
      const { client, game } = await cutShort(args, ANALYSED_GAME, (c) => nextGame(c, 'thinking'));
      expect(game.verdicts).toEqual([null]);
      expect(await client.yourMove()).toMatchObject({ verdicts: ['excellent', null] });
    });

    it('does not judge again a move already judged', async () => {
      const args = ['--loss=e2e4:5', '--hold-depth=1'];
      const { client, game, engines } = await cutShort(args, ANALYSED_GAME, async (c) => {
        while (!(await nextGame(c, 'thinking')).verdicts![0]);
      });
      expect(game.verdicts).toEqual(['excellent']);
      expect(await client.yourMove()).toMatchObject({ verdicts: ['excellent', null] });
      // No reply search, which could have judged it otherwise.
      const [engine] = await startedEngines(engines);
      expect(engine!.transcript()).not.toContain('> go depth 9');
    });

    it('takes up the opening move of a game the engine starts', async () => {
      const { start, restart } = host();
      await start();
      const { token, client } = await newBrowser({
        ...NEW_GAME,
        humanColor: 'black',
        limit: SLOW_LIMIT,
      });
      await nextGame(client, 'thinking');
      await restart();
      const { client: again, game } = await reconnect(token);
      expect(game).toMatchObject({ phase: 'thinking', moves: [] });
      expect((await again.yourMove()).moves).toHaveLength(1);
    });

    it('waits for a free slot, trying again at the next connection', async () => {
      const { start, restart } = host();
      await start({ profiles: [scoredFake('--hold=e2e4')] });
      const { token, client } = await newBrowser();
      await client.yourMove();
      const other = await newBrowser();
      await other.client.yourMove();
      client.send({ type: 'move', uci: 'e2e4' });
      await nextGame(client, 'thinking');

      const engines = vi.spyOn(UciEngine, 'start');
      await restart({ profiles: [scoredFake()], engineLimit: 1 });
      const { client: holder } = await reconnect(other.token);
      holder.send({ type: 'move', uci: 'd2d4' });
      await holder.yourMove();
      const { client: refused, game } = await reconnect(token);
      expect(game.phase).toBe('thinking');
      expect(await refused.next()).toEqual(engineLimitError(1));

      holder.send({ type: 'resign' });
      await engineStopped((await startedEngines(engines))[0]!);
      const { client: again } = await reconnect(token);
      expect((await again.yourMove()).moves).toHaveLength(2);
    });
  });

  it('keeps a finished game for review, without the profile it was played on', async () => {
    const { start, restart } = host();
    await start();
    const { token, client } = await newBrowser();
    await client.yourMove();
    await playAndExpect(client, 'e2e4', 'a7a5');
    client.send({ type: 'resign' });
    const over = await nextGame(client, 'over');

    await restart({ profiles: [fakeAnalysisProfile()] });
    const { client: again, game } = await reconnect(token);
    expect(game).toEqual(over);
    again.send({ type: 'analyse', ply: 1 });
    expect(await again.next()).toMatchObject({ type: 'analysis', ply: 1 });
  });

  it('ends a game whose profile is gone, until it is back', async () => {
    const { start, restart } = host();
    await start();
    const { token, client } = await newBrowser();
    await client.yourMove();
    await playAndExpect(client, 'e2e4', 'a7a5');

    await restart({ profiles: [] });
    expect((await reconnect(token)).game).toMatchObject({
      phase: 'over',
      reason: 'StratChess (fake) is no longer set up on this server',
      moves: ['e2e4', 'a7a5'],
    });
    await restart();
    const { client: again, game } = await reconnect(token);
    expect(game.phase).toBe('human');
    await playAndExpect(again, 'd2d4', 'a5a4');
  });

  it.each([
    ['a limit', NEW_GAME, { elo: 1300 }, 'plays only at its own strength'],
    [
      'levels',
      { ...NEW_GAME, limit: undefined, level: 1 },
      { levels: false },
      'does not play levels',
    ],
  ])('ends a game whose profile no longer plays %s', async (_, request, change, reason) => {
    const { start, restart } = host();
    const profile = { ...scoredFake(), levels: true };
    await start({ profiles: [profile] });
    const { token, client } = await newBrowser(request);
    await client.yourMove();
    await restart({ profiles: [{ ...profile, ...change }] });
    expect((await reconnect(token)).game).toMatchObject({
      phase: 'over',
      reason: `StratChess (fake) ${reason}`,
    });
  });

  it('plays on after an engine that could not start is mended', async () => {
    const { start, restart } = host();
    await start({ profiles: [scoredFake('--hold=e2e4')] });
    const { token, client } = await newBrowser();
    await client.yourMove();
    client.send({ type: 'move', uci: 'e2e4' });
    await nextGame(client, 'thinking');

    await restart({ profiles: [{ ...scoredFake(), executable: 'no-such-engine-executable' }] });
    const { client: failed } = await reconnect(token);
    expect((await nextGame(failed, 'over')).reason).toContain('failed');
    await restart({ profiles: [scoredFake()] });
    const { client: again } = await reconnect(token);
    expect((await again.yourMove()).moves).toHaveLength(2);
  });

  it('forgets the game of a browser whose pairing was revoked', async () => {
    const { file, store, start, restart } = host();
    await start();
    const revoked = await newBrowser();
    await revoked.client.yourMove();
    const kept = await newBrowser();
    await kept.client.yourMove();
    store.save(store.load().filter((p) => p.token !== revoked.token));
    await restart();
    expect(file.read()).toContain(kept.token);
    expect(file.read()).not.toContain(revoked.token);
    await playAndExpect((await reconnect(kept.token)).client, 'e2e4', 'a7a5');
  });

  it('drops a game it cannot read, keeping the others', async () => {
    const { file, lines, start, restart } = host();
    await start();
    const bad = await newBrowser();
    await bad.client.yourMove();
    const good = await newBrowser();
    await good.client.yourMove();
    await app.close();
    const saved = JSON.parse(file.read()!) as { games: Record<string, { moves: string[] }> };
    saved.games[bad.token]!.moves = ['e2e5'];
    file.write(JSON.stringify(saved));

    await restart();
    expect((await reconnect(good.token)).game.phase).toBe('human');
    const client = await connect(app, bad.token);
    expect(await client.next()).toMatchObject({ type: 'hello', hasGame: false });
    expect(lines.join('\n')).toContain('dropped a saved game');
    expect(lines.join('\n')).not.toContain(bad.token);
  });

  it('plays on when a save fails', async () => {
    const write = () => {
      throw Object.assign(new Error('locked'), { code: 'EPERM' });
    };
    const { lines, start } = host({ ...memoryGameFile(), write });
    await start();
    const { client } = await newBrowser();
    await client.yourMove();
    await playAndExpect(client, 'e2e4', 'a7a5');
    expect(lines.join('\n')).toContain('could not save the games: EPERM');
  });

  describe('on disk', () => {
    let dir: string;
    beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'saved-games-'))));
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('reads back what it wrote, leaving no other file', async () => {
      const path = join(dir, 'host', 'games.json');
      const { start, restart } = host(diskGameFile(path));
      await start();
      const { token, client } = await newBrowser();
      await client.yourMove();
      await playAndExpect(client, 'e2e4', 'a7a5');
      await restart();
      expect((await reconnect(token)).game.moves).toEqual(['e2e4', 'a7a5']);
      expect(readdirSync(join(dir, 'host'))).toEqual(['games.json']);
    });

    it.each([
      ['damaged', (token: string) => `x${token}`],
      [
        'from another version',
        (token: string) => JSON.stringify({ version: 0, games: { [token]: {} } }),
      ],
    ])('sets aside a file that is %s, and starts', async (_, text) => {
      const path = join(dir, 'games.json');
      const { lines, start, restart } = host(diskGameFile(path));
      await start();
      const token = await pairedToken();
      writeFileSync(path, text(token));
      await restart();
      const client = await connect(app, token);
      expect(await client.next()).toMatchObject({ type: 'hello', hasGame: false });
      client.send(NEW_GAME);
      await client.yourMove();
      expect(readFileSync(`${path}.bad`, 'utf8')).toBe(text(token));
      expect(lines.join('\n')).toContain('damaged or from another version');
      // An error from `JSON.parse` would quote only the start.
      expect(lines.join('\n')).not.toContain(token.slice(0, 8));
    });
  });
});

describe('lifecycle log', () => {
  /** An app whose log lines land in the returned array. */
  async function buildLogged(options: Partial<AppOptions> = {}) {
    const lines: string[] = [];
    await build({ log: (text) => lines.push(text), ...options });
    return lines;
  }

  /** Waits for an entry reading `text` after its timestamp. */
  const logged = (lines: string[], text: string) =>
    vi.waitFor(() =>
      expect(lines.map((line) => /^\d{4}-\d\d-\d\dT[\d:.]+Z (.*)$/s.exec(line)?.[1])).toContain(
        text,
      ),
    );

  it('logs a browser connecting', async () => {
    const lines = await buildLogged();
    await connect(app, await pairedToken());
    await logged(lines, `${ADDRESS} connected, no game started`);
  });

  it('logs a browser refused for not being paired', async () => {
    const lines = await buildLogged();
    await (
      await connect(app, 'guess')
    ).closed;
    await logged(lines, `${ADDRESS} refused: not paired`);
  });

  it('logs a browser refused at the engine limit', async () => {
    const lines = await buildLogged({ engineLimit: 2 });
    await browserInGame();
    await browserInGame();
    const refused = await connect(app, await pairedToken(), OTHER_ADDRESS);
    refused.send(NEW_GAME);
    await logged(lines, `${OTHER_ADDRESS} refused: limit of 2 engines reached`);
  });

  it('logs a replaced connection, with no close line for the old socket', async () => {
    const lines = await buildLogged();
    const token = await pairedToken();
    const first = await connect(app, token);
    await connect(app, token, OTHER_ADDRESS);
    await first.closed;
    await logged(lines, `${ADDRESS} replaced by ${OTHER_ADDRESS}`);
    expect(lines.join('\n')).not.toContain('socket closed');
  });

  it('logs a close and a reconnect, without claiming a game that never started', async () => {
    const lines = await buildLogged();
    const token = await pairedToken();
    const first = await connect(app, token);
    first.ws.terminate();
    await logged(lines, `${ADDRESS} socket closed, grace period of 60000 ms started`);
    await connect(app, token);
    await logged(lines, `${ADDRESS} reconnected, no game started`);
  });

  it('logs a reconnect that resumes a game', async () => {
    const lines = await buildLogged();
    const token = await pairedToken();
    const first = await connect(app, token);
    first.ws.send(JSON.stringify(NEW_GAME));
    await first.yourMove();
    first.ws.terminate();
    await logged(lines, `${ADDRESS} socket closed, grace period of 60000 ms started`);
    await connect(app, token);
    await logged(lines, `${ADDRESS} reconnected, resumed the game`);
  });

  it('logs the grace period running out', async () => {
    const lines = await buildLogged({ graceMs: 20 });
    const first = await connect(app, await pairedToken());
    first.ws.send(JSON.stringify(NEW_GAME));
    await first.yourMove();
    first.ws.terminate();
    await logged(lines, `${ADDRESS} grace period ran out, engine stopped, game held`);
  });

  it('logs the grace period running out during a search', async () => {
    const lines = await buildLogged({ graceMs: 20 });
    const { client } = await tokenInGame(SLOW_LIMIT);
    await moveAndLeave(client, 'e2e4');
    await logged(lines, `${ADDRESS} grace period ran out, engine stops once idle, game held`);
  });

  it('does not claim the grace period ran out when the server shuts down', async () => {
    const lines = await buildLogged({ graceMs: 20 });
    const first = await connect(app, await pairedToken());
    first.ws.send(JSON.stringify(NEW_GAME));
    await first.yourMove();
    await app.close();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(lines.join('\n')).not.toContain('grace period ran out');
  });

  it('never logs the token', async () => {
    const lines = await buildLogged({ graceMs: 20, engineLimit: 1 });
    const token = await pairedToken();
    const first = await connect(app, token);
    first.ws.send(JSON.stringify(NEW_GAME));
    await first.yourMove();
    const otherToken = await pairedToken();
    const refused = await connect(app, otherToken, OTHER_ADDRESS);
    refused.send(NEW_GAME);
    await logged(lines, `${OTHER_ADDRESS} refused: limit of 1 engines reached`);
    const second = await connect(app, token);
    await first.closed;
    await (
      await connect(app, 'guess-at-a-token')
    ).closed;
    second.ws.terminate();
    await logged(lines, `${ADDRESS} grace period ran out, engine stopped, game held`);
    const output = lines.join('\n');
    expect(output).not.toContain(token);
    expect(output).not.toContain(otherToken);
    expect(output).not.toContain('guess-at-a-token');
  });
});
