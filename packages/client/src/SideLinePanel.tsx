import { useEffect, useRef } from 'react';
import { sanMoves } from '@stratchess-ui/shared';
import { keepInView } from './keepInView.ts';
import { numberedMoves } from './notation.ts';
import type { LineEnding, SideLine } from './review.ts';

type SideLinePanelProps = {
  /** The game's position the line leaves from. */
  fen: string;
  line: SideLine;
  ending?: LineEnding;
  /** The host can analyse, but the player has it off. */
  analyseOff: boolean;
  onStep: (at: number) => void;
  onBack: () => void;
};

/** GameReview's side line: the moves tried on the board, and the way back to the game. */
export function SideLinePanel({
  fen,
  line,
  ending,
  analyseOff,
  onStep,
  onBack,
}: SideLinePanelProps) {
  const moves = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const item = moves.current?.querySelector<HTMLElement>('[aria-current]');
    if (moves.current && item) keepInView(moves.current, item);
  }, [line]);
  return (
    <>
      <section className="side-line" aria-label="Trying moves" data-testid="side-line">
        <div className="side-line-head">
          <div>
            <h3>Trying moves</h3>
            <p>{analyseOff ? 'Analyse is off' : 'Game unchanged'}</p>
          </div>
          <button type="button" className="side-line-back" onClick={onBack}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M9 6l-5 5 5 5M4 11h10a5 5 0 0 1 0 10h-2" />
            </svg>
            Back to game
          </button>
        </div>
        <p ref={moves} className="side-line-moves">
          {numberedMoves(fen, sanMoves(fen, line.moves)).map(({ number, san }, i) => (
            <span key={i}>
              {number && <span className="number">{number}</span>}
              <button
                type="button"
                className={i >= line.at ? 'ahead' : undefined}
                aria-current={i + 1 === line.at || undefined}
                onClick={() => onStep(i + 1)}
              >
                {san}
              </button>
            </span>
          ))}
        </p>
      </section>
      {ending && (
        <p className="side-line-end" role="status" data-testid="side-line-end">
          {ending.termination === 'checkmate' ? 'Checkmate' : 'Stalemate'} in this line
        </p>
      )}
    </>
  );
}
