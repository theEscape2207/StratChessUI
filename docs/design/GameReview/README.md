# GameReview

The screen after a game: step through the moves and see what each of the human's moves was worth.
Same layout as GameScreen; the sidebar changes. The verdicts, scores and best moves are the ones
judged during play, so a game played with Move Feedback off has none. **Analyse** adds a live search
of the position on the board.

**Use** once the game is over. GameOverDialog's **Review game**, its ×, or a tap on its scrim closes
into it; a game already over when the page loads opens straight in it. It lands on the last move.

**Sidebar, top to bottom** title "Game review"; in a side line, the SideLine panel; with Analyse on, SearchInfo with the live line;
MoveFeedback for the selected move when it is the human's; the MoveList, every move selectable, each of the human's moves with its verdict badge and
its score; the toolbar; the verdict tally; one primary **New game**, which opens the NewGameForm in
its place, prefilled with the game just played, with Cancel back to review; More (closed).

**Toolbar** first / previous / next / last and Analyse, then Copy FEN (the position on the board) and
Copy PGN.
It sits under the MoveList rather than at the bottom, so on a phone the stepping buttons stay just
below the board and the moves. First goes to the start position, before any move.

**Analyse** an icon button (a pulse line) that toggles, `aria-pressed`: `muted` when off, `accent`
on `panel-raised` when on. Off by default and kept per browser. Shown only when the host has an
analysis engine. While on, the engine searches the position on the board for up to 8 s, and its line
streams into SearchInfo under the title, clamped to two lines on a phone as in play. Once a line for
the position shown arrives, its score drives the EvalBar and its first move the best-move arrow. A
line about another position, as just after a step, never shows. MoveFeedback keeps the stored best
line as text. Switching it off returns the stored EvalBar and arrow.

**Board** shows the selected move: its position, last-move highlight and, on a human move, its
QualityBadge on the to-square and the best-move arrow. The side to move can be played, either side's
pieces, except behind GameOverDialog.

**Side line** a move that is not the game's next one opens one: moves tried from that position, for
both sides, shown by SideLine's panel and frame. The game's own next move just steps along the game.
There is one at a time and nothing is saved. While it is open:
- Nothing stored shows: no badge, MoveFeedback, stored arrow or stored score. The EvalBar and arrow
  come from the live line alone, and the bar is level until it reports.
- The stepping buttons move within the side line. Previous from its first move, and First, go to the
  position it left from, back in the game.
- A different move from the middle of the line replaces the rest of it.
- The MoveList is dimmed, and hidden below 960px so that the stepping buttons stay on the screen. A
  tap on a game move goes there and closes the side line.
- Copy FEN copies the position on the board; Copy PGN stays the game.

**Try** a button beside a suggested line plays it as a side line: its first move on the board, the rest
ahead for the stepping buttons. The two suggestions answer different questions and can show at once,
so each has its own:
- Beside MoveFeedback, when it names another move: what should I have played? The line leaves the
  game before the move played, and Back to game returns to that move. Its accessible name is "Try the
  best move's line".
- Beside the live line in SearchInfo: what happens now? The line goes on from the position shown, and
  in a side line replaces the rest of it. Its accessible name is "Try the engine's line".

It is a secondary button only 26px tall, to sit with the step icons, with a 44px tap area: a filled
play triangle and "Try" at 13px. Below 960px the one in SearchInfo sits beside the PV alone, so that
the stats keep the full width and the stepping buttons stay on the screen. The text of the line is not tappable, as nothing would show that it
is. There is none behind GameOverDialog.

**Best-move arrow** on a human move where another move was best: from the best move's from-square to
its to-square, drawn on the position after the move played, in Chessground's `blue` brush, apart
from the hint's green. None when the move played was the best. With Analyse on, the live line's
first move takes its place: the best move *from* the position shown, as on Lichess, for any move.

**EvalBar** follows the selection: the score of the human's latest scored move at or before the
selected one, so stepping onto the engine's reply keeps the bar where the human's move left it, rather
than emptying it on every other step. Empty before the human's first move. With Analyse on, the
live line's score.

**Tally** each verdict's count on the human's moves, in two columns: Great, Best and Excellent
on the left, Inaccuracy, Mistake and Blunder on the right. A row is an 18px QualityBadge, the word in
`caption` `muted`, the count in the `move` style at the row's end. A move with no verdict (a hinted
turn, the opening's first moves) counts nowhere.

**Engine moves** show their SAN alone: no badge, score, MoveFeedback or stored arrow. Analyse
searches their positions like any other, but judges no move.

**Under the board** the StatusLine with the result, as on GameScreen once the dialog is closed.
**Player strips** carry the outcome in the chip (`won` on `accent`, `lost` / `draw` on `panel`);
their captures follow the board.

**Not here** Resign, Undo and Hint belong to the game in progress; Flip board lives in Settings.
Several engine lines, several or saved side lines, verdicts on a side line's moves and an eval graph
are out of scope for now.

**Moment shown** the human (white) has stepped back to 4. Nc3, an inaccuracy where O-O was best, with
Analyse off. The
line played is legal; the verdicts and scores are illustrative.
