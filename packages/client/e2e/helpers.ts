import { expect, type Page } from '@playwright/test';
import type { AnalysisUpdate, GameState, SearchReport, ServerMessage } from '@stratchess-ui/shared';

// The server runs the fake engine, which answers its first legal move (see playwright.config.ts).
export const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export const chip = (page: Page, side: 'engine' | 'human') =>
  page.getByTestId(`strip-${side}`).getByTestId('chip');

export async function expectYourMove(page: Page) {
  await expect(chip(page, 'human')).toHaveText('your move');
}

export async function expectThinking(page: Page) {
  await expect(chip(page, 'engine')).toHaveText('thinking');
}

export async function expectFen(page: Page, fen: string) {
  await expect(page.getByTestId('board')).toHaveAttribute('data-fen', fen);
}

export async function currentFen(page: Page) {
  return page.getByTestId('board').getAttribute('data-fen');
}

/** The FEN shows nowhere: the closed transcript quotes it, unseen, once the engine has searched. */
export async function expectFenNotShown(page: Page, fen: string) {
  await expect(page.getByText(fen).filter({ visible: true })).toHaveCount(0);
}

/** Clicks (or taps, on touch devices) a square on the board, seen from `bottom`'s side. */
export async function tapSquare(page: Page, sq: string, touch: boolean, bottom = 'white') {
  const { x, y } = await squareCenter(page, sq, bottom);
  if (touch) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
}

/** Drags a piece with the mouse, which Chessground takes on a touch device too. */
export async function dragMove(page: Page, uci: string, bottom = 'white') {
  const from = await squareCenter(page, uci.slice(0, 2), bottom);
  const to = await squareCenter(page, uci.slice(2, 4), bottom);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
}

/** A square's centre on screen, once the board is scrolled into view. */
async function squareCenter(page: Page, sq: string, bottom: string) {
  const board = page.getByTestId('board');
  // Pressing New game scrolls the form into view, which can push the top ranks off screen.
  // Chessground caches the board's position until it sees the scroll event, so wait for it.
  await board.evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        const before = scrollY;
        el.scrollIntoView({ block: 'nearest' });
        if (scrollY === before) resolve();
        else addEventListener('scroll', () => resolve(), { once: true });
      }),
  );
  const box = (await board.boundingBox())!;
  const square = box.width / 8;
  let file = sq.charCodeAt(0) - 'a'.charCodeAt(0);
  let rank = Number(sq[1]) - 1;
  if (bottom === 'black') [file, rank] = [7 - file, 7 - rank];
  return { x: box.x + (file + 0.5) * square, y: box.y + (7 - rank + 0.5) * square };
}

export async function playMove(page: Page, uci: string, touch: boolean, bottom = 'white') {
  await tapSquare(page, uci.slice(0, 2), touch, bottom);
  await tapSquare(page, uci.slice(2, 4), touch, bottom);
}

/** During play the new-game form waits behind a button of the same name. */
export async function showNewGameForm(page: Page) {
  const reveal = page.getByTestId('show-new-game');
  if (await reveal.isVisible()) await reveal.click();
}

/**
 * For a test of the opponent's own searches: with feedback on, the engine also searches on the
 * human's turn, and its lines join the transcript.
 */
export async function turnOffFeedback(page: Page) {
  await showNewGameForm(page);
  await page.getByLabel('Move Feedback').uncheck();
}

/** For a browser that started without the fixture's stored choice, such as a fresh pairing. */
export async function openMore(page: Page) {
  if (!(await page.getByTestId('more').evaluate((el: HTMLDetailsElement) => el.open))) {
    await moreSummary(page).click();
  }
}

/** Opens or closes More. */
export const moreSummary = (page: Page) =>
  page.getByTestId('more').getByText('More', { exact: true });

/** The form's submit, not the game-over dialog's New game, which only opens the form. */
export async function submitNewGame(page: Page) {
  await page.locator('form.new-game').getByRole('button', { name: 'New game' }).click();
}

/**
 * Opens the app as the paired browser, waits until whatever game it resumes is idle, and opens the
 * new-game form.
 */
export async function openSettled(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'New game' })).toBeVisible();
  // With no game to resume there is no chip, which not.toHaveText would wait for in vain.
  await expect(chip(page, 'engine').filter({ hasText: /thinking|starting/ })).toHaveCount(0);
  await showNewGameForm(page);
}

// White mates with Rb8 and has equal material otherwise. The fake-play engine scores a mate in
// one as a mate and anything else by material, so any other move gives up a won game: a blunder.
export const MATE_IN_ONE = '6k1/5ppp/8/8/8/8/r4PPP/1R4K1 w - - 0 1';

/** Starts a game against the fake-play engine from `fen`, with or without Move Feedback. */
export async function newGameFromFen(page: Page, fen: string, analysis: boolean) {
  await showNewGameForm(page);
  await page.getByRole('combobox', { name: 'Engine' }).selectOption('fake-play');
  await page.getByRole('combobox', { name: 'Limit' }).selectOption('depth');
  await page.getByLabel('Start position').fill(fen);
  await page.getByLabel('Move Feedback').setChecked(analysis);
  await submitNewGame(page);
  // The game this browser resumed can read "your move" too, so wait for the new one's position.
  await expectFen(page, fen);
  await expectYourMove(page);
}

/** Starts a game with a depth limit, which the fake answers at once; it sleeps out a move time. */
export async function newGame(page: Page, side: 'white' | 'black' = 'white') {
  await showNewGameForm(page);
  await page.getByLabel(side, { exact: true }).check();
  await openMore(page);
  await page.getByRole('combobox', { name: 'Limit' }).selectOption('depth');
  await submitNewGame(page);
  await expectYourMove(page);
}

/**
 * Plays a move as `side` and waits for the engine's reply. The reply can come too fast to see
 * "thinking", and "your move" still shows before the move lands, so this waits on the FEN: it
 * must differ from before the move and have `side` to move again.
 */
export async function playAndAwaitReply(page: Page, uci: string, touch: boolean, side = 'white') {
  const before = await currentFen(page);
  await playMove(page, uci, touch, side);
  await expect
    .poll(async () => {
      const now = await currentFen(page);
      return now !== before && now?.split(' ')[1] === side[0];
    })
    .toBe(true);
  await expectYourMove(page);
}

/** The move list shows exactly these moves in SAN, white's and black's in turn, verdicts aside. */
export async function expectMoves(page: Page, sans: string[]) {
  await expect(page.getByTestId('moves').locator('.san')).toHaveText(sans);
}

const SCRIPTED_GAME: GameState = {
  startFen: START,
  fen: START,
  moves: [],
  humanColor: 'black',
  engineName: 'Fake',
  limit: { depth: 3 },
  phase: 'thinking',
  hintsLeft: 3,
};

/**
 * Stands in for the server, so a test can send exactly the messages it needs. `analysis`: the host
 * has an analysis engine.
 */
export async function scriptedServer(page: Page, { analysis = false } = {}) {
  let send: (msg: ServerMessage) => void = () => {};
  let drop = () => {};
  // A connection gets the latest game, as from the real server.
  let current = SCRIPTED_GAME;
  const newGames: unknown[] = [];
  const takebacks: unknown[] = [];
  const resigns: unknown[] = [];
  const hints: unknown[] = [];
  const analyses: unknown[] = [];
  await page.routeWebSocket(/\/ws/, (ws) => {
    send = (msg) => ws.send(JSON.stringify(msg));
    drop = () => void ws.close();
    ws.onMessage((data) => {
      const msg = JSON.parse(String(data));
      if (msg.type === 'new-game') newGames.push(msg);
      if (msg.type === 'takeback') takebacks.push(msg);
      if (msg.type === 'resign') resigns.push(msg);
      if (msg.type === 'hint') hints.push(msg);
      if (msg.type === 'analyse' || msg.type === 'analyse-stop') analyses.push(msg);
    });
    const engines = [{ id: 'fake', name: 'Fake' }];
    send({ type: 'hello', engines, hasGame: true, ...(analysis && { analysis: true as const }) });
    send({ type: 'game', game: current });
  });
  await page.goto('/');
  await expectThinking(page);
  return {
    game: (game: Partial<GameState>) => {
      current = { ...SCRIPTED_GAME, ...game };
      send({ type: 'game', game: current });
    },
    search: (fen: string, info: SearchReport) => send({ type: 'search', fen, info }),
    analysis: (update: AnalysisUpdate) => send({ type: 'analysis', ...update }),
    /** Closes the socket, as a lost connection would; the page reconnects. */
    drop: () => drop(),
    error: (reason: string) => send({ type: 'error', reason }),
    newGames,
    takebacks,
    resigns,
    hints,
    analyses,
  };
}
