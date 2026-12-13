/**
 * Scrolls the list, never the page, until `item` is in view: Chessground keeps the board's bounds
 * until it sees a scroll event, so moving the page under it would misplace taps.
 */
export function keepInView(list: HTMLElement, item: HTMLElement) {
  const box = list.getBoundingClientRect();
  const { top, bottom } = item.getBoundingClientRect();
  if (top < box.top) list.scrollTop -= box.top - top;
  else if (bottom > box.bottom) list.scrollTop += bottom - box.bottom;
}
