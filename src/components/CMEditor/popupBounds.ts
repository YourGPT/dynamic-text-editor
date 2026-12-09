// Keeps the editor's popups (the {{ menu and its pickers, the Ask AI toolbar and panel) inside the part of the
// page where they can be seen.
//
// CodeMirror only keeps a popup inside the browser window. An editor in a side panel or next to one lost the
// popup's buttons under that panel's edge (or its scrollbar). CodeMirror places its popups inside the space
// tooltipSpace gives, each time it measures, so this gives it the visible part of the page around the editor.

import { EditorView, tooltips } from "@codemirror/view";

/** Space kept between a popup and the edge */
const MARGIN = 4;
/** Below this there's no room to fit anything (the editor is scrolled out of its container): use the window */
const MIN_WIDTH = 120;

/**
 * The left and right edges of what can be seen around the editor: inside the window, and inside every container
 * that cuts off what sticks out sideways. Not only the nearest one: a page's scroll area can run under a side
 * panel, and the layout box around it (overflow: hidden) cuts it off at the panel's edge.
 *
 * A popup fixed to the window isn't really cut off by those boxes, but they mark what the page shows. The cost:
 * inside a card narrower than a popup that hides its overflow, the popup is held to the card's width.
 */
function visibleArea(view: EditorView): { left: number; right: number } {
  let left = MARGIN;
  let right = document.documentElement.clientWidth - MARGIN;
  for (let el = view.dom.parentElement; el && el !== document.body; el = el.parentElement) {
    if (getComputedStyle(el).overflowX === "visible") continue;
    const elLeft = el.getBoundingClientRect().left + el.clientLeft;
    left = Math.max(left, elLeft + MARGIN);
    // clientWidth leaves out the scrollbar, which would cover the popup's edge
    right = Math.min(right, elLeft + el.clientWidth - MARGIN);
  }
  return { left, right };
}

/**
 * Where CodeMirror may place popups: the visible area's width, and the whole window's height (a short scroll
 * area, like a dialog's, would squeeze the popups). CodeMirror asks only while a popup is shown.
 */
export const keepPopupsInView = tooltips({
  tooltipSpace: (view) => {
    const bottom = document.documentElement.clientHeight;
    const { left, right } = visibleArea(view);
    if (right - left < MIN_WIDTH) return { top: 0, bottom, left: 0, right: document.documentElement.clientWidth };
    return { top: 0, bottom, left, right };
  },
});
