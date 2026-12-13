import type { ReactNode } from 'react';

type SuggestionProps = {
  /** The button's accessible name, as two suggestions can show at once. */
  label: string;
  /** Opens the line on the board; without it there is no button. */
  onTry?: () => void;
  children: ReactNode;
};

/** A line the engine suggests, with GameReview's button to play it as a side line. */
export function Suggestion({ label, onTry, children }: SuggestionProps) {
  return (
    <div className="suggestion">
      {children}
      {onTry && (
        <button type="button" className="try" aria-label={label} onClick={onTry}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M8 5v14l11-7z" />
          </svg>
          Try
        </button>
      )}
    </div>
  );
}
