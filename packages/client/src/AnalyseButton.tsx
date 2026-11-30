/** GameReview's switch for the live search of the position on the board. */
export function AnalyseButton({ on, onToggle }: { on: boolean; onToggle: (on: boolean) => void }) {
  return (
    <button
      type="button"
      className="icon"
      aria-label="Analyse"
      title="Analyse"
      aria-pressed={on}
      onClick={() => onToggle(!on)}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M3 12h4l3-7 4 14 3-7h4" />
      </svg>
    </button>
  );
}
