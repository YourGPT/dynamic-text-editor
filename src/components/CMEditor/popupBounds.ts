// Keeps the editor's popups (the {{ menu and its pickers, the Ask AI toolbar and panel) inside the part of the
// page where they can be seen.
//
// CodeMirror only keeps a popup inside the browser window. An editor in a side panel or a dialog is cut off at
// that container's edge, so a popup next to it ran under the edge (or its scrollbar) and lost its buttons.

import { EditorView, ViewPlugin } from "@codemirror/view";

/** Space kept between a popup and the edge */
const MARGIN = 4;
/** Below this there's no room to fit anything (the editor is scrolled out of its container): leave the popup alone */
const MIN_WIDTH = 120;

/**
 * The left and right edges of what can be seen around the editor: inside every container that cuts off what
 * sticks out sideways, and inside the window. Not only the nearest one: a scroll area can run under a side
 * panel and be cut off by an outer container at the panel's edge.
 */
function visibleArea(editorBox: HTMLElement): { left: number; right: number } {
  let left = MARGIN;
  let right = document.documentElement.clientWidth - MARGIN;
  for (let el = editorBox.parentElement; el && el !== document.body; el = el.parentElement) {
    if (getComputedStyle(el).overflowX === "visible") continue;
    const elLeft = el.getBoundingClientRect().left + el.clientLeft;
    left = Math.max(left, elLeft + MARGIN);
    // clientWidth leaves out the scrollbar, which would cover the popup's edge
    right = Math.min(right, elLeft + el.clientWidth - MARGIN);
  }
  return { left, right };
}

/** Move each shown popup back inside the visible area, and narrow it when the area is narrower */
function fitPopups(view: EditorView) {
  // Hidden popups are parked far above (top: -10000px), and new ones have no position yet
  const popups = Array.from(view.dom.querySelectorAll<HTMLElement>(".cm-tooltip")).filter((p) => p.style.left && p.style.top !== "-10000px");
  if (!popups.length) return; // most changes are typing with no popup open: skip the measuring
  // The host's box around the editor sizes the text, not the popups: start from what holds that box
  const editorBox = view.dom.parentElement;
  if (!editorBox) return;
  const bounds = visibleArea(editorBox);
  const width = bounds.right - bounds.left;
  if (width < MIN_WIDTH) return;
  for (const popup of popups) {
    // Narrowed earlier and there's more room now (a side panel closed): give back the popup's own max width.
    // Only written when it changes, since each write runs this again
    const own = popup.dataset.ownMaxWidth;
    if (own !== undefined && parseFloat(popup.style.maxWidth) < width - 0.5) {
      popup.style.maxWidth = own;
      delete popup.dataset.ownMaxWidth;
    }
    if (popup.getBoundingClientRect().width > width + 0.5) {
      if (popup.dataset.ownMaxWidth === undefined) popup.dataset.ownMaxWidth = popup.style.maxWidth;
      popup.style.maxWidth = `${width}px`;
    }
    const rect = popup.getBoundingClientRect();
    const shift = rect.right > bounds.right ? rect.right - bounds.right : rect.left < bounds.left ? rect.left - bounds.left : 0;
    // Works for both fixed and absolute popups: either way "left" moves the popup by the same amount
    if (Math.abs(shift) > 0.5) popup.style.left = `${parseFloat(popup.style.left) - shift}px`;
  }
}

/**
 * CodeMirror writes a popup's position whenever it measures (on scroll, resize, typing). A mutation observer runs
 * right after each write and before the page is painted, so a popup is never seen in the spot it's moved from.
 * When the editor's box changes width (a side panel opens or closes) the popup can keep its spot, so nothing is
 * written: a resize observer fits it then.
 */
export const keepPopupsInView = ViewPlugin.fromClass(
  class {
    private observer: MutationObserver;
    private resizeObserver: ResizeObserver | null = null;

    constructor(view: EditorView) {
      this.observer = new MutationObserver(() => fitPopups(view));
      this.observer.observe(view.dom, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"] });
      if (typeof ResizeObserver !== "undefined") {
        this.resizeObserver = new ResizeObserver(() => fitPopups(view));
        this.resizeObserver.observe(view.dom.parentElement ?? view.dom);
      }
    }

    destroy() {
      this.observer.disconnect();
      this.resizeObserver?.disconnect();
    }
  }
);
