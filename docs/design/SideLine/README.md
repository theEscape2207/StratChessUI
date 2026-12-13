# SideLine

The moves the player is trying in GameReview, off the game, and the way back: a panel in the sidebar
and a frame round the board.

**Use** first in the sidebar, under its title, while the board shows a side line; gone as soon as the
board is back in the game. The frame and the panel's edge share the `side-line` colour, which says
that the two belong together.

**The consumer supplies** the position the line left the game from, its moves, how many of them are
on the board, whether Analyse is off, how the line ended if it did, and `onStep(at)` and `onBack()`.

**Anatomy**
- **Panel:** `panel` ground with a 4px `side-line` edge on the left. "Trying moves" in the `feedback`
  style over "Game unchanged" in `caption` `muted`; "Analyse is off" instead when the host could
  analyse but the player has it off. On the right a secondary **Back to game** button, 44px tall, with
  a return arrow: it goes to the move the player left.
- **Moves:** numbered SAN in the `move` style, wrapping, numbers in `muted`. Each move is a button,
  32px tall; the one on the board sits on a `panel-raised` chip, later ones are `muted` and regular
  weight. At most four rows, then it scrolls and keeps the current move in view.
- **Ending:** a row under the panel in the `feedback` style, "Checkmate in this line" or "Stalemate in
  this line". A draw by rule with moves left is no ending: the line can go on.
- **Frame:** see Board.

Hand-written from `packages/client/src/SideLinePanel.tsx` and `app.css` (`.side-line`).
