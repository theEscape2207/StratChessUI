import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import {
  currentFen,
  expectFen,
  expectYourMove,
  MATE_IN_ONE,
  newGameFromFen,
  openSettled,
  playAndAwaitReply,
  scriptedServer,
  START,
  submitNewGame,
  tapSquare,
} from './helpers.ts';

const AFTER_H3 = '6k1/5ppp/8/8/8/7P/r4PP1/1R4K1 b - - 0 1';
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const AFTER_E4_E5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';

const step = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const moveButton = (page: Page, san: string) =>
  page.getByTestId('moves').getByRole('button', { name: san });
const boardBadge = (page: Page) => page.getByTestId('board-badge');
const feedback = (page: Page) => page.getByTestId('move-feedback');
const evalBar = (page: Page) => page.getByTestId('eval-bar');
const board = (page: Page) => page.getByTestId('board');
// Not filtered on visibility: Playwright sees a straight arrow's line as a box of zero width.
// Chessground's blue brush, which the design gives the best move apart from the hint's green.
const blueArrow = (page: Page) => page.locator('svg.cg-shapes line[stroke="#003088"]');
const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Game' });
const tallyRow = (scope: Locator, word: string) =>
  scope.getByTestId('tally').getByRole('listitem').filter({ hasText: word });

test('steps back to a blunder, with its badge and feedback on a locked board', async ({
  page,
  hasTouch,
}) => {
  await openSettled(page);
  await newGameFromFen(page, MATE_IN_ONE, true);
  await playAndAwaitReply(page, 'h2h3', hasTouch);
  await page.getByRole('button', { name: 'Resign' }).click();
  await page.getByRole('button', { name: 'Resign' }).click();
  await expect(tallyRow(page.getByRole('dialog'), 'Blunder')).toHaveText(/Blunder1$/);
  await page.getByRole('dialog').getByRole('button', { name: 'Review game' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // On the engine's last move: no feedback or badge of its own.
  const final = await currentFen(page);
  await expect(step(page, 'Last move')).toBeDisabled();
  await expect(feedback(page)).toHaveCount(0);
  await expect(boardBadge(page)).toHaveCount(0);
  await expect(board(page)).not.toHaveAttribute('data-best-move');
  await expect(tallyRow(sidebar(page), 'Blunder')).toHaveText(/Blunder1$/);
  await expect(tallyRow(sidebar(page), 'Best')).toHaveText(/Best0$/);
  // The engine's reply keeps the bar where h3 left it.
  const afterH3 = await evalBar(page).getAttribute('aria-label');
  expect(afterH3).not.toBe('Evaluation not yet known');

  await step(page, 'Previous move').click();
  await expectFen(page, AFTER_H3);
  await expect(evalBar(page)).toHaveAttribute('aria-label', afterH3!);
  // The list's score is the one MoveFeedback gives the move.
  const score = await page.getByTestId('feedback-chip').first().textContent();
  await expect(moveButton(page, 'h3').locator('.score')).toHaveText(score!);
  await expect(moveButton(page, 'Ra1').locator('.score')).toHaveCount(0);
  // The fake engine's best is its first legal move, here Ra1.
  await expect(board(page)).toHaveAttribute('data-best-move', 'b1a1');
  await expect(blueArrow(page)).toHaveCount(1);
  await expect(boardBadge(page)).toHaveAttribute('data-square', 'h3');
  await expect(boardBadge(page).getByRole('img', { name: 'blunder' })).toHaveText('??');
  await expect(page.getByTestId('feedback-played')).toContainText('h3 is a blunder');
  await expect(page.getByTestId('moves').locator('[aria-current]')).toContainText('h3');

  await moveButton(page, 'Ra1').click();
  await expectFen(page, final!);
  await expect(feedback(page)).toHaveCount(0);

  // The start position, where white could mate: the board must not let the rook move.
  await step(page, 'First move').click();
  await expectFen(page, MATE_IN_ONE);
  await expect(boardBadge(page)).toHaveCount(0);
  await expect(evalBar(page)).toHaveAttribute('aria-label', 'Evaluation not yet known');
  await expect(blueArrow(page)).toHaveCount(0);
  await step(page, 'Last move').click();
  await expectFen(page, final!);
  await expect(board(page)).not.toHaveAttribute('data-best-move');
  await step(page, 'First move').click();
  await tapSquare(page, 'b1', hasTouch);
  // Chessground draws a selection on its next frame, and keeps spare squares hidden.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  await expect(page.locator('cg-board square.move-dest').filter({ visible: true })).toHaveCount(0);

  // A game already over when the page loads opens in review, on the last move.
  await page.reload();
  await expect(step(page, 'Last move')).toBeDisabled();
  await expectFen(page, final!);
  await step(page, 'Previous move').click();
  await expectFen(page, AFTER_H3);

  await page.getByTestId('show-new-game').click();
  await page.getByLabel('Start position').fill('');
  await submitNewGame(page);
  await expectFen(page, START);
  await expectYourMove(page);
});

test('Analyse searches the position shown, and the browser keeps it on', async ({
  page,
  hasTouch,
}) => {
  await openSettled(page);
  await newGameFromFen(page, MATE_IN_ONE, true);
  await playAndAwaitReply(page, 'h2h3', hasTouch);
  await page.getByRole('button', { name: 'Resign' }).click();
  await page.getByRole('button', { name: 'Resign' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Review game' }).click();
  const analyse = page.getByRole('button', { name: 'Analyse' });
  const stats = page.getByTestId('search-stats');
  await expect(analyse).toHaveAttribute('aria-pressed', 'false');
  await expect(stats).toHaveCount(0);

  await step(page, 'Previous move').click();
  await expectFen(page, AFTER_H3);
  await expect(board(page)).toHaveAttribute('data-best-move', 'b1a1');
  await analyse.click();
  await expect(analyse).toHaveAttribute('aria-pressed', 'true');
  // The fake analysis engine answers at once, a depth 1 line led by the first legal move.
  await expect(stats).toHaveText(/^depth 1/);
  await expect(board(page)).toHaveAttribute('data-best-move', 'a2a1');

  // Before the human's first move there is no stored score, but the live search has one: white
  // mates in one.
  await step(page, 'First move').click();
  await expect(stats).toContainText('#1');
  await expect(evalBar(page)).not.toHaveAttribute('aria-label', 'Evaluation not yet known');
  await expect(board(page)).toHaveAttribute('data-best-move', 'b1a1');
  // The engine's move has no stored best move either.
  await step(page, 'Last move').click();
  await expect(board(page)).toHaveAttribute('data-best-move', 'b1a1');

  await analyse.click();
  await expect(stats).toHaveCount(0);
  await expect(board(page)).not.toHaveAttribute('data-best-move');
  await step(page, 'First move').click();
  await expect(evalBar(page)).toHaveAttribute('aria-label', 'Evaluation not yet known');

  await analyse.click();
  await page.reload();
  await expect(analyse).toHaveAttribute('aria-pressed', 'true');
  await expect(stats).toHaveText(/^depth 1/);
});

test('a live line shows only on its own position, and a reconnect asks again', async ({ page }) => {
  const server = await scriptedServer(page, { analysis: true });
  server.game({
    humanColor: 'white',
    moves: ['e2e4', 'e7e5'],
    fen: AFTER_E4_E5,
    lastMove: 'e7e5',
    phase: 'over',
    result: 'black',
    termination: 'resignation',
  });
  // Nothing is searched behind the game-over dialog.
  await page.getByRole('button', { name: 'Analyse' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(server.analyses).toEqual([]);
  await page.getByRole('dialog').getByRole('button', { name: 'Review game' }).click();
  const stats = page.getByTestId('search-stats');
  await expect.poll(() => server.analyses).toEqual([{ type: 'analyse', ply: 2 }]);
  server.analysis({ ply: 2, fen: AFTER_E4_E5, info: { depth: 7, score: { cp: 25 }, pv: ['Nf3'] } });
  await expect(stats).toHaveText(/^depth 7/);
  await expect(board(page)).toHaveAttribute('data-best-move', 'g1f3');

  // Until the new search reports, the last line is about another position.
  await step(page, 'Previous move').click();
  await expectFen(page, AFTER_E4);
  await expect(stats).toHaveCount(0);
  await expect(board(page)).not.toHaveAttribute('data-best-move');
  await expect.poll(() => server.analyses.at(-1)).toEqual({ type: 'analyse', ply: 1 });

  server.drop();
  await expect.poll(() => server.analyses.length, { timeout: 10_000 }).toBe(3);
  expect(server.analyses.at(-1)).toEqual({ type: 'analyse', ply: 1 });
});

test('the move list keeps the selected move in view, and the page stays put', async ({ page }) => {
  const server = await scriptedServer(page);
  // Knights out and back, fifteen times: more rows than the list has room for.
  const moves = Array.from({ length: 15 }, () => ['g1f3', 'g8f6', 'f3g1', 'f6g8']).flat();
  server.game({
    humanColor: 'white',
    moves,
    lastMove: 'f6g8',
    fen: START,
    phase: 'over',
    result: 'draw',
    termination: 'threefold repetition',
  });
  const list = page.getByTestId('moves');
  const current = list.locator('[aria-current]');
  const shown = () =>
    current.evaluate((item) => {
      const box = item.closest('ol')!.getBoundingClientRect();
      const { top, bottom } = item.getBoundingClientRect();
      return top >= box.top - 1 && bottom <= box.bottom + 1;
    });
  await expect(step(page, 'Last move')).toBeDisabled();
  await expect(current).toHaveText('Ng8');
  // Played without Move Feedback: nothing to count.
  await expect(page.getByTestId('tally')).toHaveCount(0);
  expect(await shown()).toBe(true);

  const scrollY = await page.evaluate(() => window.scrollY);
  await step(page, 'First move').click();
  await step(page, 'Next move').click();
  await expect(current).toHaveText('Nf3');
  await expect.poll(shown).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollY);
});

test("review shows every verdict, and the strips' captures follow the board", async ({ page }) => {
  const server = await scriptedServer(page);
  // 1. e4 d5 2. exd5, and white resigned.
  server.game({
    humanColor: 'white',
    moves: ['e2e4', 'd7d5', 'e4d5'],
    verdicts: ['best', null, 'great'],
    fen: 'rnbqkbnr/ppp1pppp/8/3P4/8/8/PPPP1PPP/RNBQKBNR b KQkq - 0 2',
    lastMove: 'e4d5',
    phase: 'over',
    result: 'black',
    termination: 'resignation',
  });
  await expect(step(page, 'Last move')).toBeDisabled();
  const captures = page.getByTestId('strip-human').getByTestId('captures');
  await expect(captures.getByRole('img')).toHaveCount(1);
  // Every verdict shows in review, best and great too.
  await expect(page.getByTestId('moves').getByTestId('quality-badge')).toHaveCount(2);
  // This host has no analysis engine.
  await expect(page.getByRole('button', { name: 'Analyse' })).toHaveCount(0);
  await expect(tallyRow(sidebar(page), 'Best')).toHaveText(/Best1$/);
  await expect(tallyRow(sidebar(page), 'Great')).toHaveText(/Great1$/);

  await step(page, 'Previous move').click();
  await expect(captures.getByRole('img')).toHaveCount(0);
  await expect(page.getByTestId('moves').locator('[aria-current]')).toHaveText('d5');
  await step(page, 'First move').click();
  await expectFen(page, START);
  await expect(page.getByTestId('moves').locator('[aria-current]')).toHaveCount(0);
  await expect(step(page, 'Previous move')).toBeDisabled();
});
