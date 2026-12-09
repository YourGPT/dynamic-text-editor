// "Ask AI": select text and a small toolbar appears under it. Describe the change in plain words
// (e.g. "if the country is India say Namaste, otherwise Hello") or pick a quick action. The editor
// asks the host app's AI (the onAIEdit prop), checks the {{ }} tags in the answer, and shows a
// preview before anything changes. The editor knows nothing about the API; the host app decides.

import { closeCompletion } from "@codemirror/autocomplete";
import { EditorSelection, EditorState, Facet, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, repositionTooltips, showTooltip, Tooltip, TooltipView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { scanTags, tagHelperName } from "./templateTags";
import { findTemplateIssues, getTemplateIssues, TemplateIssue, templateConfigFacet } from "./validator";

export type AIEditMode = "edit" | "fix" | "simplify" | "explain";

export interface AIEditRequest {
  /** edit: follow the instruction · fix: repair the {{ }} problems · simplify · explain: describe it in plain words */
  mode: AIEditMode;
  /** What the user typed (empty for the quick actions) */
  instruction: string;
  /** The selected text */
  selectedText: string;
  /** The whole editor text, for context */
  fullText: string;
  /** The last suggestion, when the user asks for a change to it or it had problems */
  previousResult?: string;
  /** Problems the editor found in the selection or in the last suggestion, in plain words */
  problems: string[];
  /** Variables available in this editor, e.g. CONTACT.email */
  variables: string[];
}

/** Returns the replacement text (or, for "explain", the explanation) */
export type AIEditHandler = (request: AIEditRequest, signal: AbortSignal) => Promise<string>;

export const aiEditFacet = Facet.define<AIEditHandler, AIEditHandler | null>({
  combine: (values) => (values.length ? values[values.length - 1] : null),
});

/** The selected text handed to the host app's chat (e.g. a copilot), to keep working on it there */
export interface SendToChatRequest {
  /** The selected text */
  selectedText: string;
  /** Where the selection starts and ends in the editor text */
  from: number;
  to: number;
  /** The whole editor text */
  fullText: string;
  /** What the user typed in the Ask AI panel, or the instruction behind its suggestion */
  instruction?: string;
  /** The Ask AI panel's current suggestion, if it has one */
  suggestion?: string;
}

export type SendToChatHandler = (request: SendToChatRequest) => void;

export interface SendToChatConfig {
  handler: SendToChatHandler;
  /** Name of the chat on the buttons, e.g. "Copilot" */
  label: string;
}

export const sendToChatFacet = Facet.define<SendToChatConfig, SendToChatConfig | null>({
  combine: (values) => (values.length ? values[values.length - 1] : null),
});

// ── State: the open panel, and whether the mouse is still selecting ─────────

interface PanelRange {
  from: number;
  to: number;
  /** Quick action to run as soon as the panel opens */
  autoRun?: AIEditMode;
  /** Open above the start of the text instead of below its end, where the toolbar was (see toolbarTarget) */
  atStart?: boolean;
}

const openPanelEffect = StateEffect.define<PanelRange>();
const closePanelEffect = StateEffect.define<null>();

// The tooltip object is created once per opening and kept in the state: CodeMirror keeps a tooltip's
// DOM only while it gets the very same object, so a reconfigure (e.g. a parent re-render) must not
// build a new one, or the panel would lose what the user typed and the AI's suggestion
const panelField = StateField.define<{ range: PanelRange; tooltip: Tooltip } | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(openPanelEffect)) return { range: e.value, tooltip: panelTooltip(e.value) };
      if (e.is(closePanelEffect)) return null;
    }
    // The text under the panel changed, so its suggestion no longer fits
    if (value && tr.docChanged) return null;
    return value;
  },
  provide: (field) => [
    showTooltip.from(field, (value) => value?.tooltip ?? null),
    // Keep the text being edited highlighted while focus is in the panel
    EditorView.decorations.from(field, (value) => (value && value.range.to > value.range.from ? Decoration.set(targetMark.range(value.range.from, value.range.to)) : Decoration.none)),
  ],
});

const targetMark = Decoration.mark({ class: "cm-ai-target" });

function openPanel(view: EditorView, target: { from: number; to: number; atStart?: boolean }, autoRun?: AIEditMode): boolean {
  if (!view.state.facet(aiEditFacet) || target.from === target.to) return false;
  // The variable / timezone picker would otherwise stay open next to the panel
  closeCompletion(view);
  view.dispatch({ effects: openPanelEffect.of({ from: target.from, to: target.to, autoRun, atStart: target.atStart }) });
  return true;
}

/**
 * The {{ }} block or tag around a position: the innermost {{#x}}…{{/x}} block (from the opening
 * tag to the closing one), or else the single tag the position is in.
 */
function findTemplateAt(text: string, pos: number): { from: number; to: number } | null {
  const tags = scanTags(text);
  const stack: Array<{ name: string; from: number }> = [];
  let best: { from: number; to: number } | null = null;
  for (const tag of tags) {
    const content = tag.content.trim().replace(/^~/, "").trim();
    // {{#x}} and inverse {{^x}} open a block (a bare {{^}} is an else)
    if (/^[#^]\s*[A-Za-z_]/.test(content)) {
      stack.push({ name: tagHelperName(content), from: tag.from });
    } else if (content.startsWith("/")) {
      const name = tagHelperName(content);
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].name !== name) continue;
        const block = { from: stack[i].from, to: tag.to };
        if (block.from <= pos && pos <= block.to && (!best || block.to - block.from < best.to - best.from)) best = block;
        stack.length = i;
        break;
      }
    }
  }
  if (best) return best;
  const tag = tags.find((t) => t.closed && t.from <= pos && pos <= t.to);
  return tag ? { from: tag.from, to: tag.to } : null;
}

// Whether the last mouse press landed on text. A press in empty space (below the last line, past a
// line's end) still puts the cursor at the nearest position, which can be the edge of a tag
const clickOnTextEffect = StateEffect.define<boolean>();
const clickOnTextField = StateField.define<boolean>({
  create: () => true,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(clickOnTextEffect)) return e.value;
    return value;
  },
});

/** True when (x, y) is on a line's text, within about one character of the nearest cursor position */
function isOnText(view: EditorView, x: number, y: number): boolean {
  const pos = view.posAtCoords({ x, y });
  if (pos === null) return false;
  const reach = parseFloat(getComputedStyle(view.contentDOM).fontSize) || 14;
  // Both sides, for a position where a long line wraps
  return ([-1, 1] as const).some((side) => {
    const c = view.coordsAtPos(pos, side);
    return !!c && y >= c.top - 2 && y <= c.bottom + 2 && Math.abs(x - c.left) <= reach;
  });
}

// The block / tag the user clicked into (no selection needed); typing or moving away clears it
const clickTargetField = StateField.define<{ from: number; to: number } | null>({
  create: () => null,
  update(value, tr) {
    if (tr.docChanged || tr.effects.some((e) => e.is(openPanelEffect))) return null;
    if (tr.selection) {
      const sel = tr.state.selection.main;
      if (sel.empty && tr.isUserEvent("select.pointer") && tr.state.facet(aiEditFacet) && tr.state.field(clickOnTextField)) {
        return findTemplateAt(tr.state.doc.toString(), sel.head);
      }
      return null;
    }
    return value;
  },
  provide: (field) =>
    EditorView.decorations.from(field, (value) => (value ? Decoration.set(clickTargetMark.range(value.from, value.to)) : Decoration.none)),
});

const clickTargetMark = Decoration.mark({ class: "cm-ai-click-target" });

// While the mouse is still selecting, the toolbar waits, so it doesn't jump around under the pointer
const setSelectingEffect = StateEffect.define<boolean>();
const selectingField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setSelectingEffect)) return e.value;
    return value;
  },
});

const trackMouseSelection = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0 || !view.state.facet(aiEditFacet)) return false;
    view.dispatch({ effects: [setSelectingEffect.of(true), clickOnTextEffect.of(isOnText(view, event.clientX, event.clientY))] });
    // Usually a mouseup; dragging the selected text (drag and drop), a cancelled pointer or leaving the
    // window never sends one, and the toolbar would stay hidden until the next click
    const ends: Array<[EventTarget, string]> = [[document, "mouseup"], [document, "dragend"], [document, "pointercancel"], [window, "blur"]];
    const done = () => {
      for (const [target, type] of ends) target.removeEventListener(type, done, true);
      // After CodeMirror has applied the final selection
      setTimeout(() => view.dispatch({ effects: setSelectingEffect.of(false) }));
    };
    for (const [target, type] of ends) target.addEventListener(type, done, true);
    return false;
  },
});

// ── DOM helpers ─────────────────────────────────────────────────────────────

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// Lucide icon paths
const ICONS = {
  sparkles: [
    "M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z",
    "M20 3v4",
    "M22 5h-4",
  ],
  wrench: ["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"],
  help: ["M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20", "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", "M12 17h.01"],
  simplify: ["M21 6H3", "M15 12H3", "M10 18H3"],
  check: ["M20 6 9 17l-5-5"],
  insertBelow: ["M20 4v7a4 4 0 0 1-4 4H4", "m9 10-5 5 5 5"],
  retry: ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5"],
  x: ["M18 6 6 18", "m6 6 12 12"],
  arrowUp: ["m5 12 7-7 7 7", "M12 19V5"],
  stop: ["M9 9h6v6H9z"],
  chat: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z", "M13 8H7", "M17 12H7"],
};

function icon(name: keyof typeof ICONS, size = 14): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  // Scales with the editor's text size (see uiScale)
  svg.style.width = svg.style.height = `calc(${size}px * var(--cm-ai-scale, 1))`;
  for (const d of ICONS[name]) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}

/** The toolbar and panel follow the editor's text size (12px to 14px; 1 at 14px), like their em-based CSS */
function setUIScale(dom: HTMLElement, view: EditorView) {
  const size = parseFloat(getComputedStyle(view.dom).fontSize) || 14;
  dom.style.setProperty("--cm-ai-scale", String(Math.min(Math.max(size, 12), 14) / 14));
}

/** The text with its {{ }} tags coloured, for the preview */
function renderTemplate(text: string): HTMLElement {
  const box = el("div", "cm-ai-preview");
  let last = 0;
  for (const tag of scanTags(text)) {
    if (tag.from > last) box.appendChild(document.createTextNode(text.slice(last, tag.from)));
    box.appendChild(el("span", "cm-ai-preview-tag", text.slice(tag.from, tag.to)));
    last = tag.to;
  }
  if (last < text.length) box.appendChild(document.createTextNode(text.slice(last)));
  return box;
}

/** Drop code fences the AI may wrap the answer in */
function cleanAnswer(answer: string): string {
  let text = (answer || "").trim();
  const fenced = text.match(/^```[\w-]*\n?([\s\S]*?)\n?```$/);
  if (fenced) text = fenced[1].trim();
  return text;
}

/** Keep the spaces / line breaks that were around the selection */
function keepOuterWhitespace(original: string, replacement: string): string {
  const lead = original.match(/^\s*/)?.[0] || "";
  const trail = original.match(/\s*$/)?.[0] || "";
  return lead + replacement.trim() + trail;
}

/** Errors the new text would add: checked in the whole text, since a block can span the selection edge */
function newErrors(state: EditorState, from: number, to: number, replacement: string): TemplateIssue[] {
  const config = { ...state.facet(templateConfigFacet), validate: true };
  const doc = state.doc.toString();
  // Same clock for both: messages include a preview of the current time, which must not count as a change
  const now = new Date();
  const before = findTemplateIssues(doc, config, -1, now).filter((i) => i.severity === "error");
  const after = findTemplateIssues(doc.slice(0, from) + replacement + doc.slice(to), config, -1, now).filter((i) => i.severity === "error");
  const end = from + replacement.length;
  const oldMessages = new Set(before.map((i) => i.message));
  return after.filter((i) => (i.to > from && i.from < end) || !oldMessages.has(i.message));
}

// ── Toolbar next to the selection ───────────────────────────────────────────

/**
 * What the toolbar acts on: the selected text, or the {{ }} block the user clicked into. atStart: show the toolbar
 * (and the panel it opens) above the start instead of below the end. A selection made upwards ends at its start,
 * where the mouse or cursor is; below its end the toolbar could be scrolled out of sight. A clicked block puts it
 * above too, since the variable picker opens below the cursor.
 */
function toolbarTarget(state: EditorState): { from: number; to: number; clicked: boolean; atStart: boolean } | null {
  if (!state.facet(aiEditFacet) || state.field(panelField, false) || state.field(selectingField, false)) return null;
  const sel = state.selection.main;
  if (!sel.empty) return state.sliceDoc(sel.from, sel.to).trim() ? { from: sel.from, to: sel.to, clicked: false, atStart: sel.head < sel.anchor } : null;
  const clicked = state.field(clickTargetField, false);
  return clicked ? { ...clicked, clicked: true, atStart: true } : null;
}

function hasProblemsIn(state: EditorState, from: number, to: number): boolean {
  return getTemplateIssues(state).some((i) => i.severity === "error" && i.to > from && i.from < to);
}

function toolbarTooltip(state: EditorState): Tooltip | null {
  const target = toolbarTarget(state);
  if (!target) return null;
  const hasProblems = hasProblemsIn(state, target.from, target.to);
  const range = { from: target.from, to: target.to, atStart: target.atStart };
  return {
    pos: target.atStart ? target.from : target.to,
    above: target.atStart,
    arrow: false,
    create: (view) => {
      const dom = el("div", "cm-ai-toolbar");
      setUIScale(dom, view);
      dom.setAttribute("role", "toolbar");
      // Keep the editor focused (and the selection) while clicking
      dom.addEventListener("mousedown", (e) => e.preventDefault());

      const ask = el("button", "cm-ai-toolbar-ask");
      ask.type = "button";
      ask.title = target.clicked ? "Describe a change and AI rewrites this block" : "Describe a change and AI rewrites the selected text";
      ask.append(icon("sparkles", 15), el("span", "", "Ask AI"));
      ask.addEventListener("click", () => openPanel(view, range));
      dom.append(ask, el("span", "cm-ai-toolbar-divider"));

      const action = (label: string, name: keyof typeof ICONS, mode: AIEditMode, tone = "") => {
        const b = el("button", `cm-ai-toolbar-btn${tone ? ` ${tone}` : ""}`);
        b.type = "button";
        b.append(icon(name, 13), el("span", "", label));
        b.addEventListener("click", () => openPanel(view, range, mode));
        dom.appendChild(b);
      };
      if (hasProblems) action("Fix", "wrench", "fix", "is-danger");
      action("Explain", "help", "explain");
      action("Simplify", "simplify", "simplify");

      // Hand the selection to the host app's chat, to work on it there
      const chat = state.facet(sendToChatFacet);
      if (chat) {
        const b = el("button", "cm-ai-toolbar-btn");
        b.type = "button";
        b.title = `Ask about this in ${chat.label}`;
        b.append(icon("chat", 13), el("span", "", chat.label));
        b.addEventListener("click", () => {
          view.dispatch({ selection: EditorSelection.cursor(range.to) });
          chat.handler({ selectedText: view.state.sliceDoc(range.from, range.to), from: range.from, to: range.to, fullText: view.state.doc.toString() });
        });
        dom.append(el("span", "cm-ai-toolbar-divider"), b);
      }
      return { dom };
    },
  };
}

// What the toolbar shows; the same key keeps the same tooltip (no rebuild or re-animation on re-renders)
function toolbarKey(state: EditorState): string {
  const target = toolbarTarget(state);
  if (!target) return "";
  return `${target.from}:${target.to}:${target.clicked}:${target.atStart}:${hasProblemsIn(state, target.from, target.to)}:${state.facet(sendToChatFacet)?.label ?? ""}`;
}

const toolbarField = StateField.define<{ key: string; tooltip: Tooltip | null }>({
  create: (state) => ({ key: toolbarKey(state), tooltip: toolbarTooltip(state) }),
  update(value, tr) {
    if (tr.docChanged || tr.selection || tr.reconfigured || tr.effects.some((e) => e.is(openPanelEffect) || e.is(closePanelEffect) || e.is(setSelectingEffect))) {
      const tooltip = toolbarTooltip(tr.state);
      const key = toolbarKey(tr.state);
      if (tooltip && value.tooltip && key === value.key && !tr.docChanged) return value;
      return { key, tooltip };
    }
    return value;
  },
  provide: (field) => showTooltip.from(field, (value) => value.tooltip),
});

// ── Hide the boxes while their block is covered ─────────────────────────────

/**
 * The toolbar and panel are fixed-position boxes above the page, so CodeMirror keeps showing them
 * while their block is scrolled under a sticky header (it only hides them once the block leaves the
 * editor). Check what is really on screen at the block and hide the box while something else covers it.
 */
const coverWatcher = ViewPlugin.fromClass(
  class {
    private onScroll = () => this.schedule();
    private listening = false;

    constructor(private view: EditorView) {
      this.listen(!!view.state.facet(aiEditFacet));
    }

    /** Page scroll and resize listeners only while Ask AI is turned on in this editor */
    private listen(on: boolean) {
      if (on === this.listening) return;
      this.listening = on;
      if (on) {
        window.addEventListener("scroll", this.onScroll, { capture: true, passive: true });
        window.addEventListener("resize", this.onScroll, { passive: true });
      } else {
        window.removeEventListener("scroll", this.onScroll, { capture: true });
        window.removeEventListener("resize", this.onScroll);
      }
    }

    update(update: ViewUpdate) {
      this.listen(!!update.state.facet(aiEditFacet));
      if (!this.listening) return;
      if (update.docChanged || update.selectionSet || update.geometryChanged || update.transactions.length) this.schedule();
    }

    schedule() {
      this.view.requestMeasure({ key: this, read: () => this.read(), write: (covered) => this.write(covered) });
    }

    /**
     * Anchor position of each AI box, keyed by the box's class. atStart: the box sits at the start of the text,
     * so where a line wraps right there, the text to check is the one after the anchor, not before it.
     */
    private anchors(): Array<{ box: string; pos: number; atStart: boolean }> {
      const { state } = this.view;
      const list: Array<{ box: string; pos: number; atStart: boolean }> = [];
      const panel = state.field(panelField, false);
      if (panel) list.push({ box: "cm-ai-panel", pos: panel.range.atStart ? panel.range.from : panel.range.to, atStart: !!panel.range.atStart });
      const target = toolbarTarget(state);
      if (target) list.push({ box: "cm-ai-toolbar", pos: target.atStart ? target.from : target.to, atStart: target.atStart });
      return list;
    }

    private read(): Map<string, boolean> {
      const covered = new Map<string, boolean>();
      for (const { box, pos, atStart } of this.anchors()) {
        const at = this.view.coordsAtPos(pos, atStart || pos === 0 ? 1 : -1);
        if (!at) continue; // off screen: CodeMirror already hides it
        const x = Math.min(Math.max(at.left, 0), window.innerWidth - 1);
        const y = (at.top + at.bottom) / 2;
        const hit = document.elementFromPoint(x, y);
        // Our own text, or one of our popups over it, means the block is visible
        covered.set(box, !hit || !(this.view.contentDOM.contains(hit) || hit.closest(".cm-tooltip")));
      }
      return covered;
    }

    private write(covered: Map<string, boolean>) {
      for (const box of ["cm-ai-panel", "cm-ai-toolbar"]) {
        const tooltip = this.view.dom.querySelector(`.${box}`)?.closest(".cm-tooltip");
        tooltip?.classList.toggle("cm-ai-covered", covered.get(box) === true);
      }
    }

    destroy() {
      window.removeEventListener("scroll", this.onScroll, { capture: true });
      window.removeEventListener("resize", this.onScroll);
    }
  }
);

// ── The panel ───────────────────────────────────────────────────────────────

function panelTooltip(range: PanelRange): Tooltip {
  return {
    // Where the toolbar was, so it opens where the user is looking (CodeMirror flips it when there's no room)
    pos: range.atStart ? range.from : range.to,
    above: !!range.atStart,
    arrow: false,
    create: (view) => createPanel(view, range),
  };
}

interface MenuItem {
  label: string;
  icon: keyof typeof ICONS;
  tone?: string;
  hint?: string;
  run: () => void;
}

function createPanel(view: EditorView, range: PanelRange): TooltipView {
  const selectedText = view.state.sliceDoc(range.from, range.to);
  const selectionProblems = getTemplateIssues(view.state)
    .filter((i) => i.severity === "error" && i.to > range.from && i.from < range.to)
    .map((i) => i.message);

  let controller: AbortController | null = null;
  let result = ""; // the current suggestion (edit modes)
  // The last request, so Try again repeats it exactly (a follow-up changes the suggestion it was asked about)
  let lastRun: { mode: AIEditMode; instruction: string; previousResult: string | null } | null = null;
  let items: MenuItem[] = [];
  let active = 0;

  const dom = el("div", "cm-ai-panel");
  setUIScale(dom, view);
  // No wider than a narrow editor (like a side panel), but never cramped
  const ownMaxWidth = `min(calc(100vw - 32px), ${Math.max(Math.round(view.dom.getBoundingClientRect().width), 320)}px)`;
  dom.style.maxWidth = ownMaxWidth;
  let room = 0; // the width of the space it was last placed in
  // Focusable itself, so a click on its text (to read or select the suggestion) keeps the focus inside the
  // editor instead of moving it to the page: that would fire the host's onBlur and stop the keys below
  dom.tabIndex = -1;
  dom.addEventListener("mousedown", (e) => {
    e.stopPropagation();
    // Buttons keep the focus in the text field, as the toolbar does (Safari doesn't focus buttons on click)
    if ((e.target as HTMLElement).closest("button")) e.preventDefault();
  });
  // A plain click on the panel (not a text selection) puts the cursor back in the text field
  dom.addEventListener("mouseup", (e) => {
    const target = e.target as HTMLElement;
    if (target === input || target.closest("button")) return;
    setTimeout(() => {
      if (!window.getSelection()?.toString() && dom.isConnected) input.focus();
    });
  });

  // Suggestion / explanation card (empty until there is one)
  const resultBox = el("div", "cm-ai-result");

  // Input row
  const inputRow = el("div", "cm-ai-input-row");
  const input = el("textarea", "cm-ai-input");
  input.rows = 1;
  input.placeholder = "Ask AI to edit… e.g. say Namaste if the country is India";
  const send = el("button", "cm-ai-send");
  send.type = "button";
  send.title = "Send (Enter)";
  send.appendChild(icon("arrowUp", 15));
  inputRow.append(icon("sparkles", 16), input, send);

  // Status line while waiting
  const status = el("div", "cm-ai-status");

  // Action list
  const menu = el("div", "cm-ai-menu");
  menu.setAttribute("role", "listbox");

  dom.append(resultBox, inputRow, status, menu);

  const autoSize = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 110)}px`;
    send.disabled = !input.value.trim();
  };

  function renderMenu(next: MenuItem[], heading?: string) {
    items = next;
    active = 0;
    menu.replaceChildren();
    if (heading && items.length) menu.appendChild(el("div", "cm-ai-menu-heading", heading));
    items.forEach((item, index) => {
      const row = el("button", `cm-ai-menu-item${item.tone ? ` ${item.tone}` : ""}`);
      row.type = "button";
      row.setAttribute("role", "option");
      row.append(icon(item.icon, 15), el("span", "cm-ai-menu-label", item.label));
      if (item.hint) row.appendChild(el("span", "cm-ai-menu-hint", item.hint));
      row.addEventListener("mouseenter", () => highlight(index));
      row.addEventListener("click", () => item.run());
      menu.appendChild(row);
    });
    highlight(0);
  }

  function highlight(index: number) {
    active = index;
    menu.querySelectorAll(".cm-ai-menu-item").forEach((row, i) => row.classList.toggle("is-active", i === index));
  }

  function startMenu() {
    const list: MenuItem[] = [];
    if (selectionProblems.length) list.push({ label: "Fix problems", icon: "wrench", tone: "is-danger", run: () => run("fix", "") });
    list.push({ label: "Explain this", icon: "help", run: () => run("explain", "") });
    list.push({ label: "Simplify", icon: "simplify", run: () => run("simplify", "") });
    list.push(...chatItem());
    renderMenu(list, "Quick actions");
  }

  let busy = false;

  // Stop waiting for the AI and go back to the last suggestion (or the start)
  function stopRun() {
    controller?.abort();
    setBusy(false);
    if (result) showResultMenu([]);
    else startMenu();
    input.focus();
  }

  function setBusy(next: boolean) {
    busy = next;
    dom.classList.toggle("is-busy", busy);
    // Read-only, not disabled: a disabled field drops the focus, and Escape (stop) would no longer reach the panel
    input.readOnly = busy;
    if (busy) {
      status.replaceChildren(el("span", "cm-ai-dots"), el("span", "", "AI is writing…"));
      const stop = el("button", "cm-ai-stop");
      stop.type = "button";
      stop.append(icon("stop", 12), el("span", "", "Stop"));
      stop.addEventListener("click", stopRun);
      status.appendChild(stop);
      menu.replaceChildren();
    } else {
      status.replaceChildren();
    }
  }

  function closePanel(refocus = true) {
    controller?.abort();
    // Leave the focus on the page on purpose (some browsers send no blur when a focused field is removed)
    if (!refocus && dom.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    view.dispatch({ effects: closePanelEffect.of(null) });
    if (refocus) view.focus();
  }

  function replace() {
    view.dispatch({
      changes: { from: range.from, to: range.to, insert: result },
      selection: EditorSelection.range(range.from, range.from + result.length),
      effects: closePanelEffect.of(null),
      userEvent: "input.ai",
    });
    view.focus();
  }

  function insertBelow() {
    const text = `\n${result.trim()}`;
    // After the line the selection ends on (a selection ending with a line break already ends that line)
    const endsWithBreak = range.to > range.from && view.state.sliceDoc(range.to - 1, range.to) === "\n";
    const at = endsWithBreak ? range.to - 1 : view.state.doc.lineAt(range.to).to;
    view.dispatch({
      changes: { from: at, insert: text },
      selection: EditorSelection.range(at + 1, at + text.length),
      effects: closePanelEffect.of(null),
      userEvent: "input.ai",
    });
    view.focus();
  }

  function retry() {
    if (lastRun) run(lastRun.mode, lastRun.instruction, lastRun.previousResult);
  }

  // "Continue in Copilot": the selection, the instruction and the suggestion so far go to the host app's chat
  function chatItem(): MenuItem[] {
    const chat = view.state.facet(sendToChatFacet);
    if (!chat) return [];
    return [
      {
        label: `Continue in ${chat.label}`,
        icon: "chat",
        run: () => {
          const typed = input.value.trim();
          const instruction = typed || (lastRun?.mode === "edit" ? lastRun.instruction : "");
          const suggestion = result || undefined;
          closePanel(false);
          view.dispatch({ selection: EditorSelection.cursor(range.to) });
          chat.handler({ selectedText, from: range.from, to: range.to, fullText: view.state.doc.toString(), instruction: instruction || undefined, suggestion });
        },
      },
    ];
  }

  function resultHeader(label: string, badge?: { text: string; tone: string }) {
    const head = el("div", "cm-ai-result-head");
    const title = el("span", "cm-ai-result-title");
    title.append(icon("sparkles", 13), el("span", "", label));
    head.appendChild(title);
    if (badge) head.appendChild(el("span", `cm-ai-badge ${badge.tone}`, badge.text));
    return head;
  }

  function showResultMenu(issues: TemplateIssue[]) {
    renderMenu([
      { label: issues.length ? "Replace anyway" : "Replace selection", icon: "check", tone: issues.length ? "" : "is-primary", hint: "↵", run: replace },
      { label: "Insert below", icon: "insertBelow", run: insertBelow },
      { label: "Try again", icon: "retry", run: retry },
      ...chatItem(),
      { label: "Discard", icon: "x", run: () => closePanel() },
    ]);
    input.placeholder = "Tell AI what to change in this suggestion…";
  }

  function showSuggestion(issues: TemplateIssue[]) {
    const hasTags = scanTags(result).length > 0;
    const badge = issues.length ? { text: issues.length === 1 ? "1 problem" : `${issues.length} problems`, tone: "is-danger" } : hasTags ? { text: "Tags OK", tone: "is-ok" } : undefined;
    resultBox.replaceChildren(resultHeader("Suggestion", badge), renderTemplate(result));
    if (issues.length) resultBox.appendChild(el("div", "cm-ai-result-note", issues[0].message));
    dom.classList.add("has-result");
    showResultMenu(issues);
  }

  function showExplanation(text: string) {
    resultBox.replaceChildren(resultHeader("Explanation"), el("div", "cm-ai-explanation", text));
    dom.classList.add("has-result");
    renderMenu([
      { label: "Simplify", icon: "simplify", run: () => run("simplify", "") },
      ...chatItem(),
      { label: "Close", icon: "x", run: () => closePanel() },
    ]);
    input.placeholder = "Or describe a change…";
  }

  function showError() {
    resultBox.replaceChildren(el("div", "cm-ai-result-note", "Couldn't get a suggestion. Please try again."));
    dom.classList.add("has-result");
    renderMenu([
      { label: "Try again", icon: "retry", run: retry },
      { label: "Close", icon: "x", run: () => closePanel() },
    ]);
  }

  // A follow-up instruction changes the current suggestion instead of starting over. `null` means a fresh
  // run: Try again passes it as is (an `undefined` would fall back to the default, the suggestion just shown)
  async function run(mode: AIEditMode, instruction: string, previous: string | null = mode === "edit" && result ? result : null) {
    const previousResult = previous ?? undefined;
    const handler = view.state.facet(aiEditFacet);
    if (!handler) return;
    if (mode === "edit" && !instruction.trim()) {
      input.focus();
      return;
    }
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    lastRun = { mode, instruction, previousResult: previous };
    const config = view.state.facet(templateConfigFacet);
    const request: AIEditRequest = {
      mode,
      instruction: instruction.trim(),
      selectedText,
      fullText: view.state.doc.toString(),
      previousResult,
      problems: mode === "fix" ? selectionProblems : [],
      variables: config.knownVariables,
    };

    setBusy(true);
    try {
      const answer = cleanAnswer(await handler(request, signal));
      if (signal.aborted) return;
      if (!answer) throw new Error("empty");
      if (mode === "explain") {
        setBusy(false);
        showExplanation(answer);
        return;
      }
      let next = keepOuterWhitespace(selectedText, answer);
      let issues = newErrors(view.state, range.from, range.to, next);
      if (issues.length) {
        // One retry: tell the AI exactly what's wrong with its answer
        const fixed = cleanAnswer(await handler({ ...request, mode: "fix", previousResult: next, problems: issues.map((i) => i.message) }, signal));
        if (signal.aborted) return;
        if (fixed) {
          next = keepOuterWhitespace(selectedText, fixed);
          issues = newErrors(view.state, range.from, range.to, next);
        }
      }
      result = next;
      setBusy(false);
      showSuggestion(issues);
      input.value = "";
      autoSize();
    } catch {
      if (signal.aborted) return;
      setBusy(false);
      showError();
    } finally {
      if (!signal.aborted) input.focus();
    }
  }

  send.addEventListener("click", () => {
    if (!busy) run("edit", input.value);
  });
  input.addEventListener("input", autoSize);
  dom.addEventListener("keydown", (e) => {
    // A focused button (reached with Tab) handles its own Enter and Space
    if (e.target !== input && e.target !== dom) return;
    // Escape is handled by onEscape; nothing else runs while the AI is writing
    if (busy) {
      if (e.key === "Enter") e.preventDefault();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!items.length || input.value.includes("\n")) return;
      e.preventDefault();
      highlight((active + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length);
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      // Typed text is an instruction; with nothing typed, Enter picks the highlighted action
      if (input.value.trim()) run("edit", input.value);
      else items[active]?.run();
    }
  });

  // Close when clicking anywhere outside the panel, leaving focus where the user clicked
  const onOutside = (e: MouseEvent) => {
    if (!dom.contains(e.target as Node)) closePanel(false);
  };

  // Escape stops a running request, otherwise closes the panel. Listened on the window, before anything
  // else: a surrounding dialog (Radix) listens on the document in the capture phase and would close itself
  const onEscape = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !dom.contains(document.activeElement)) return;
    e.preventDefault();
    e.stopPropagation();
    if (busy) stopRun();
    else closePanel();
  };

  startMenu();
  autoSize();

  return {
    dom,
    mount: () => {
      autoSize();
      input.focus();
      document.addEventListener("mousedown", onOutside, true);
      window.addEventListener("keydown", onEscape, true);
      if (range.autoRun) run(range.autoRun, "");
    },
    // Without room for the whole panel the editor sizes it to the free space, which doesn't
    // count our 6px gap from the text: shrink by the gap so the bottom (or top) stays on screen
    positioned: (space) => {
      // And no wider than the room around the editor (see keepPopupsInView): when the panel didn't fit,
      // CodeMirror put it at the room's left edge, so narrowing it makes it fit. Placed again after a change
      // in width, since CodeMirror placed it with the old one
      const width = Math.round(space.right - space.left);
      if (width !== room) {
        room = width;
        dom.style.maxWidth = `min(${ownMaxWidth}, ${width}px)`;
        repositionTooltips(view);
      }
      if (!dom.style.height) return;
      dom.style.height = `${parseFloat(dom.style.height) - PANEL_GAP}px`;
      if (dom.classList.contains("cm-tooltip-above")) dom.style.top = `${parseFloat(dom.style.top) + PANEL_GAP}px`;
    },
    destroy: () => {
      controller?.abort();
      document.removeEventListener("mousedown", onOutside, true);
      window.removeEventListener("keydown", onEscape, true);
    },
  };
}

/** Space between the selected text and the panel (the panel's CSS margin) */
const PANEL_GAP = 6;

// The panel closes by itself when the text under it changes (e.g. the host sets a new value). If the focus
// was in the panel, it falls to the page with the panel: keep it in the editor, where the user was working
const keepFocusWhenPanelDrops = EditorView.updateListener.of((update) => {
  if (!update.docChanged || !update.startState.field(panelField, false) || update.state.field(panelField, false)) return;
  if (update.transactions.some((tr) => tr.effects.some((e) => e.is(closePanelEffect)))) return; // closed on purpose
  const active = document.activeElement;
  if (!active || active === document.body) update.view.focus();
});

/** Everything the "Ask AI" feature needs; add aiEditFacet.of(handler) to turn it on */
export const aiEditExtension = [keepFocusWhenPanelDrops, panelField, selectingField, clickOnTextField, clickTargetField, trackMouseSelection, toolbarField, coverWatcher];
