import type { Page } from '@playwright/test';
import type { GameState } from '@stratchess-ui/shared';
import { expect, test } from './fixtures.ts';
import {
  currentFen,
  expectFen,
  MATE_IN_ONE,
  newGameFromFen,
  openSettled,
  playAndAwaitReply,
  playMove,
  scriptedServer,
  START,
  tapSquare,
} from './helpers.ts';

const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const AFTER_E4_D5 = 'rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
const AFTER_EXD5 = 'rnbqkbnr/ppp1pppp/8/3P4/8/8/PPPP1PPP/RNBQKBNR b KQkq - 0 2';
const AFTER_QXD5 = 'rnb1kbnr/ppp1pppp/8/3q4/8/8/PPPP1PPP/RNBQKBNR w KQkq - 0 3';

const board = (page: Page) => page.getByTestId('board');
const panel = (page: Page) => page.getByTestId('side-line');
const tried = (page: Page) => panel(page).locator('.side-line-moves');
const shown = (page: Page) => panel(page).locator('[aria-current]');
const step = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const back = (page: Page) => page.getByRole('button', { name: 'Back to game' });
const evalBar = (page: Page) => page.getByTestId('eval-bar');
const captures = (page: Page, side: 'engine' | 'human') =>
  page.getByTestId(`strip-${side}`).getByTestId('captures').getByRole('img');

// 1. e4 d5 2. exd5, where white resigned; exd5 was an inaccuracy and e5 best.
const JUDGED: Partial<GameState> = {
  humanColor: 'white',
  moves: ['e2e4', 'd7d5', 'e4d5'],
  verdicts: ['best', null, 'inaccuracy'],
  feedback: [
    { score: { cp: 30 } },
    null,
    { score: { cp: 40 }, best: { score: { cp: 90 }, pv: ['e5', 'Bf5'] } },
  ],
  fen: AFTER_EXD5,
  lastMove: 'e4d5',
  phase: 'over',
  result: 'black',
  termination: 'resignation',
};

/** A finished game of no moves, from `fen` with white to move. */
const endedAt = (fen: string): Partial<GameState> => ({
  humanColor: 'white',
  startFen: fen,
  fen,
  moves: [],
  phase: 'over',
  result: 'black',
  termination: 'resignation',
});

async function review(page: Page, game: Partial<GameState>, analysis = false) {
  const server = await scriptedServer(page, { analysis });
  server.game(game);
  await page.getByRole('dialog').getByRole('button', { name: 'Review game' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  return server;
}

test('plays moves for both sides in review, and returns to the move it left', async ({
  page,
  hasTouch,
}) => {
  const server = await review(page, JUDGED, true);
  const badge = page.getByTestId('board-badge');
  const feedback = page.getByTestId('move-feedback');
  const inReview = async () => {
    await expectFen(page, AFTER_EXD5);
    await expect(panel(page)).toHaveCount(0);
    await expect(page.locator('.side-line-frame')).toHaveCount(0);
    await expect(badge).toHaveAttribute('data-square', 'd5');
    await expect(feedback).toBeVisible();
    await expect(board(page)).toHaveAttribute('data-best-move', 'e4e5');
    await expect(evalBar(page)).toHaveAttribute('aria-label', 'Evaluation +0.4 for white');
    await expect(captures(page, 'engine')).toHaveCount(0);
  };
  await inReview();
  const place = await board(page).boundingBox();

  await playMove(page, 'd8d5', hasTouch);
  await expectFen(page, AFTER_QXD5);
  await expect(tried(page)).toHaveText('2…Qxd5');
  await expect(panel(page)).toContainText('Analyse is off');
  await expect(page.locator('.side-line-frame')).toHaveCount(1);
  expect(await board(page).boundingBox()).toEqual(place);
  await expect(captures(page, 'engine')).toHaveCount(1);
  // Nothing the game stored is about this position.
  await expect(badge).toHaveCount(0);
  await expect(feedback).toHaveCount(0);
  await expect(board(page)).not.toHaveAttribute('data-best-move');
  await expect(evalBar(page)).toHaveAttribute('aria-label', 'Evaluation not yet known');

  await playMove(page, 'b1c3', hasTouch);
  await expect(tried(page)).toHaveText('2…Qxd53.Nc3');
  await expect(shown(page)).toHaveText('Nc3');
  await expect(step(page, 'Next move')).toBeDisabled();
  await step(page, 'Previous move').click();
  await expectFen(page, AFTER_QXD5);
  await expect(shown(page)).toHaveText('Qxd5');
  await step(page, 'Next move').click();
  await expect(shown(page)).toHaveText('Nc3');

  await back(page).click();
  await inReview();
  expect(server.analyses).toEqual([]);
});

test('steps between the game and a side line', async ({ page, hasTouch }) => {
  await review(page, JUDGED);
  await step(page, 'First move').click();
  // The game's own move is a step, not a side line.
  await playMove(page, 'e2e4', hasTouch);
  await expectFen(page, AFTER_E4);
  await expect(panel(page)).toHaveCount(0);

  await playMove(page, 'e7e5', hasTouch);
  await expect(panel(page)).toContainText('Game unchanged');
  await playMove(page, 'g1f3', hasTouch);
  await step(page, 'First move').click();
  await expectFen(page, AFTER_E4);
  await expect(panel(page)).toHaveCount(0);
  await step(page, 'Next move').click();
  await expectFen(page, AFTER_E4_D5);

  // Another move from the middle of a side line replaces the rest of it.
  await playMove(page, 'b1c3', hasTouch);
  await playMove(page, 'd5d4', hasTouch);
  await playMove(page, 'c3b1', hasTouch);
  await tried(page).getByRole('button', { name: 'Nc3' }).click();
  await expect(shown(page)).toHaveText('Nc3');
  await playMove(page, 'd5e4', hasTouch);
  await expect(tried(page)).toHaveText('2.Nc3dxe4');
});

test('a step drops the selected piece', async ({ page, hasTouch }) => {
  await review(page, JUDGED);
  // Chessground keeps spare squares, hidden.
  const selected = page.locator('cg-board square.selected').filter({ visible: true });
  await step(page, 'First move').click();
  await tapSquare(page, 'd2', hasTouch);
  await expect(selected).toHaveCount(1);
  await step(page, 'Next move').click();
  await step(page, 'Next move').click();
  await expectFen(page, AFTER_E4_D5);
  await expect(selected).toHaveCount(0);
  await tapSquare(page, 'd4', hasTouch);
  await expectFen(page, AFTER_E4_D5);
});

test('a long side line keeps its current move and the step buttons in view', async ({
  page,
  hasTouch,
}) => {
  const server = await review(page, endedAt(START), true);
  await page.getByRole('button', { name: 'Analyse' }).click();
  for (const uci of Array.from({ length: 4 }, () => ['g1f3', 'g8f6', 'f3g1', 'f6g8']).flat())
    await playMove(page, uci, hasTouch);
  await expect(tried(page).getByRole('button')).toHaveCount(16);
  server.analysis({
    ply: 0,
    fen: (await currentFen(page))!,
    info: {
      depth: 9,
      score: { cp: 20 },
      pv: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6'],
    },
  });
  await expect(page.getByTestId('search-pv')).toBeVisible();
  await expect(shown(page)).toBeInViewport({ ratio: 1 });
  await expect(step(page, 'Previous move')).toBeInViewport({ ratio: 1 });
  await tried(page).getByRole('button').first().click({ force: true });
  await expect(shown(page)).toHaveText('Nf3');
  await expect(shown(page)).toBeInViewport({ ratio: 1 });
});

test('the move list makes way for a side line and comes back at the move', async ({
  page,
  hasTouch,
  isMobile,
}) => {
  const moves = Array.from({ length: 15 }, () => ['g1f3', 'g8f6', 'f3g1', 'f6g8']).flat();
  await review(page, {
    humanColor: 'white',
    moves,
    lastMove: 'f6g8',
    fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 60 31',
    phase: 'over',
    result: 'draw',
    termination: 'threefold repetition',
  });
  const list = page.getByTestId('moves');
  await playMove(page, 'e2e4', hasTouch);
  await expect(panel(page)).toBeVisible();
  if (isMobile) await expect(list).toBeHidden();
  else await expect(list).toHaveCSS('opacity', '0.5');
  await expect(step(page, 'Previous move')).toBeInViewport();

  await back(page).click();
  const inView = () =>
    list.locator('[aria-current]').evaluate((item) => {
      const box = item.closest('ol')!.getBoundingClientRect();
      const { top, bottom } = item.getBoundingClientRect();
      return top >= box.top - 1 && bottom <= box.bottom + 1;
    });
  await expect(list).toHaveCSS('opacity', '1');
  await expect.poll(inView).toBe(true);
});

test('a tap on a game move leaves the side line', async ({ page, hasTouch, isMobile }) => {
  test.skip(isMobile, 'a phone hides the list in a side line');
  await review(page, JUDGED);
  await playMove(page, 'd8d5', hasTouch);
  await page.getByTestId('moves').getByRole('button', { name: 'e4', exact: false }).first().click();
  await expectFen(page, AFTER_E4);
  await expect(panel(page)).toHaveCount(0);
});

test('promotes in a side line, and a step drops an open picker', async ({ page, hasTouch }) => {
  const fen = '8/P6k/8/8/8/8/8/K7 w - - 0 1';
  await review(page, endedAt(fen));
  const knight = page.getByRole('button', { name: 'Promote to knight' });
  await playMove(page, 'a1b1', hasTouch);
  await playMove(page, 'h7h6', hasTouch);
  await playMove(page, 'a7a8', hasTouch);
  await expect(knight).toBeVisible();
  await step(page, 'Previous move').click();
  await step(page, 'Next move').click();
  await expect(knight).toHaveCount(0);

  await playMove(page, 'a7a8', hasTouch);
  await knight.click();
  await expectFen(page, 'N7/8/7k/8/8/8/8/1K6 b - - 0 2');
  await expect(shown(page)).toHaveText('a8=N');
});

test('a side line can end in mate or stalemate', async ({ page, hasTouch }) => {
  const server = await review(page, endedAt(MATE_IN_ONE));
  const end = page.getByTestId('side-line-end');
  await playMove(page, 'b1b8', hasTouch);
  await expect(end).toHaveText('Checkmate in this line');
  await expect(evalBar(page)).toHaveAttribute('aria-label', 'Checkmate, white wins');
  await expect(evalBar(page)).toHaveAttribute('aria-valuenow', '100');
  await expect(page.getByTestId('eval-number')).toHaveCount(0);

  server.game(endedAt('k7/8/1K6/8/8/8/8/2Q5 w - - 0 1'));
  await expect(panel(page)).toHaveCount(0);
  await playMove(page, 'c1c7', hasTouch);
  await expect(end).toHaveText('Stalemate in this line');
  await expect(evalBar(page)).toHaveAttribute('aria-valuenow', '50');
});

test('Analyse follows a side line, and a reconnect asks for it again', async ({
  page,
  hasTouch,
}) => {
  const server = await scriptedServer(page, { analysis: true });
  server.game(JUDGED);
  await page.getByRole('button', { name: 'Analyse' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Review game' }).click();
  const stats = page.getByTestId('search-stats');
  server.analysis({ ply: 3, fen: AFTER_EXD5, info: { depth: 7, score: { cp: 35 }, pv: ['Nf6'] } });
  await expect(stats).toHaveText(/^depth 7/);

  await playMove(page, 'd8d5', hasTouch);
  const request = { type: 'analyse', ply: 3, line: ['d8d5'] };
  await expect.poll(() => server.analyses.at(-1)).toEqual(request);
  await expect(panel(page)).toContainText('Game unchanged');
  await expect(stats).toHaveCount(0);
  server.analysis({ ply: 3, fen: AFTER_QXD5, info: { depth: 9, score: { cp: 60 }, pv: ['Nc3'] } });
  await expect(stats).toHaveText(/^depth 9/);
  await expect(board(page)).toHaveAttribute('data-best-move', 'b1c3');
  await expect(evalBar(page)).toHaveAttribute('aria-label', 'Evaluation +0.6 for white');

  const before = server.analyses.length;
  server.drop();
  await expect.poll(() => server.analyses.length, { timeout: 10_000 }).toBe(before + 1);
  expect(server.analyses.at(-1)).toEqual(request);
  await expectFen(page, AFTER_QXD5);

  await step(page, 'Previous move').click();
  await expect.poll(() => server.analyses.at(-1)).toEqual({ type: 'analyse', ply: 3 });
});

test('the real server searches a side line', async ({ page, hasTouch }) => {
  await openSettled(page);
  await newGameFromFen(page, MATE_IN_ONE, false);
  await playAndAwaitReply(page, 'h2h3', hasTouch);
  await page.getByRole('button', { name: 'Resign' }).click();
  await page.getByRole('button', { name: 'Resign' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Review game' }).click();
  await step(page, 'First move').click();
  await page.getByRole('button', { name: 'Analyse' }).click();
  const stats = page.getByTestId('search-stats');
  await expect(stats).toContainText('#1');
  await playMove(page, 'g2g3', hasTouch);
  await expect(panel(page)).toBeVisible();
  // The fake engine leads with black's first legal move, the rook's.
  await expect(stats).toHaveText(/^depth 1/);
  await expect(board(page)).toHaveAttribute('data-best-move', 'a2a1');
  await expect(page.getByTestId('notice')).toHaveCount(0);

  await back(page).click();
  await expectFen(page, MATE_IN_ONE);
  await expect(stats).toContainText('#1');
});
