import { moveNumber, turn, type Score } from '@stratchess-ui/shared';

/** Signed pawns, or `#3` / `#-3` for mate; from white's side, as the server sends it. */
export function formatScore(score: Score): string {
  if ('mate' in score) return `#${score.mate}`;
  return `${score.cp > 0 ? '+' : ''}${(score.cp / 100).toFixed(2)}`;
}

/** Each move of a line from `fen` with the number written before it: `14…` `Nf6`, `15.` `Nc3`. */
export function numberedMoves(
  fen: string,
  sans: readonly string[],
): { number?: string; san: string }[] {
  let number = moveNumber(fen);
  let white = turn(fen) === 'white';
  return sans.map((san, i) => {
    const move = white
      ? { number: `${number}.`, san }
      : i === 0
        ? { number: `${number}…`, san }
        : { san };
    if (!white) number++;
    white = !white;
    return move;
  });
}

/** A PV numbered from the position it starts in: `14… Nf6 15. Nc3`. */
export function numberedPv(fen: string, pv: readonly string[]): string {
  return numberedMoves(fen, pv)
    .map(({ number, san }) => (number ? `${number} ${san}` : san))
    .join(' ');
}
