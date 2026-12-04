// The {{ dropdown: search, category chips, grouped results, the variable picker (click a
// variable like CONTACT.country inside any tag) and the timezone / date-format pickers that
// open inside the timezone='…' / format='…' values of date helpers.

import { EditorState, StateEffect, StateField } from "@codemirror/state";
import { EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { acceptCompletion, closeCompletion, Completion, CompletionContext, CompletionResult, completionStatus, moveCompletionSelection, startCompletion } from "@codemirror/autocomplete";
import { findPickerTarget, findSubexpressionAt, hasKnownRoot, PickerTarget, scanTags, tagVariables } from "./templateTags";
import { editDistance, templateConfigFacet } from "./validator";
import { DATE_FORMAT_PRESETS, formatMomentPreview, getTimezones, isKnownTimezone, ObjectGroup, timezoneDetail, timezoneSearchText } from "./pickers";

export interface EditorSuggestion {
  value: string;
  label?: string;
  description?: string;
  link?: string;
  category?: string;
  type?: string;
}

type OptionKind = "suggestion" | "variable" | "timezone" | "format" | "object" | "helper";

export interface MenuOption extends Completion {
  kind: OptionKind;
  description?: string;
  link?: string;
  /** Category shown as a badge when results aren't grouped */
  badge?: string;
  /** Right-hand text (time zone offset, format string) */
  meta?: string;
  current?: boolean;
}

// ---- Category filter (chips in the header) ----

export const setCategoryEffect = StateEffect.define<string | null>();

export const categoryField = StateField.define<string | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setCategoryEffect)) value = e.value;
    return value;
  },
});

// What was typed in the dropdown's own search field; null = search by the text in the tag
export const setMenuSearchEffect = StateEffect.define<string | null>();

export const menuSearchField = StateField.define<string | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setMenuSearchEffect)) return e.value;
    // Typing in the editor or moving the cursor searches by the tag's text again
    return tr.docChanged || tr.selection ? null : value;
  },
});

// What the header should show; written by the completion source, read by the header plugin
interface MenuState {
  mode: OptionKind;
  query: string;
  count: number;
  categories: string[];
  active: string | null;
}
const menuStates = new WeakMap<EditorView, MenuState>();

// ---- Where the cursor is ----

export interface TagContext {
  /** Replace from here… */
  from: number;
  /** …to here */
  to: number;
  /** The tag is already closed, so don't add }} */
  closed: boolean;
  triple: boolean;
}

/** The {{ … }} tag the cursor is in (closed or still being typed), if any */
export function findTagContext(state: EditorState, pos: number): TagContext | null {
  const line = state.doc.lineAt(pos);
  for (const tag of scanTags(line.text)) {
    const contentFrom = line.from + tag.contentFrom;
    const contentTo = line.from + tag.contentTo;
    if (pos < contentFrom || pos > contentTo) continue;
    if (tag.closed) return { from: contentFrom, to: contentTo, closed: true, triple: tag.triple };
    // Still typing: only replace what's been typed so far, keep the rest of the line
    return { from: contentFrom, to: pos, closed: false, triple: tag.triple };
  }
  return null;
}

/** True when the dropdown should open at this position */
export function shouldOpenMenu(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  return !!findPickerTarget(line.text, line.from, pos, state.facet(templateConfigFacet)) || !!findTagContext(state, pos);
}

/** A suggestion that is a variable path like CONTACT.email (not a helper) */
export function isVariableSuggestion(s: EditorSuggestion): boolean {
  return s.type !== "function" && /^[A-Za-z_]\w*\.\S/.test((s.value || "").trim());
}

interface VariableTarget {
  from: number;
  to: number;
  value: string;
  /** The tag holds only this variable and isn't closed yet, so add }} when picking */
  close: string;
}

/**
 * The variable (e.g. CONTACT.country) under the cursor inside any {{ }} tag, if its first part
 * is a known variable group (CONTACT, VISITOR, FLOW…; any letter case, so Flow.x can be fixed).
 */
export function findVariableTarget(state: EditorState, pos: number, roots: string[]): VariableTarget | null {
  if (!roots.length) return null;
  const line = state.doc.lineAt(pos);
  for (const t of scanTags(line.text)) {
    const tag = { ...t, from: t.from + line.from, to: t.to + line.from, contentFrom: t.contentFrom + line.from, contentTo: t.contentTo + line.from };
    if (pos < tag.contentFrom || pos > tag.contentTo) continue;
    const token = tagVariables(tag).find((v) => pos >= v.from && pos <= v.to);
    if (!token || !hasKnownRoot(token.value, roots)) return null;
    const onlyThis = !tag.closed && tag.content.trim() === token.value;
    return { ...token, close: onlyThis ? (tag.triple ? "}}}" : "}}") : "" };
  }
  return null;
}

// ---- Search ----

function searchTokens(query: string): string[] {
  return query.toLowerCase().trim().split(/\s+/).filter(Boolean);
}

function rankSuggestion(s: EditorSuggestion, query: string, tokens: string[]): number {
  const label = (s.label || s.value).toLowerCase();
  const value = s.value.toLowerCase();
  const haystack = `${label} ${value} ${(s.description || "").toLowerCase()} ${(s.category || "").toLowerCase()}`;
  if (!tokens.every((t) => haystack.includes(t))) return -1;
  const q = query.toLowerCase().trim();
  // The name counts more than the snippet text: "email" should find CONTACT.email before and(a, b)
  const startsAWord = (text: string) => text.startsWith(q) || text.split(/[^a-z0-9_]+/).some((word) => word && word.startsWith(q));
  if (startsAWord(label)) return 0;
  if (startsAWord(value)) return 1; // e.g. "if" -> the {{#if …}} snippets
  if (label.includes(q)) return 2;
  if (value.includes(q)) return 3;
  return 4;
}

function sortByRank<T>(items: T[], rank: (item: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index, r: rank(item) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .map((x) => x.item);
}

// ---- Pickers ----

const detailCache = new Map<string, { minute: number; text: string }>();
function cachedTimezoneDetail(zone: string, now: Date): string {
  const minute = Math.floor(now.getTime() / 60000);
  const hit = detailCache.get(zone);
  if (hit && hit.minute === minute) return hit.text;
  const text = timezoneDetail(zone, now);
  detailCache.set(zone, { minute, text });
  return text;
}

function timezoneResult(target: PickerTarget, typed: string | null): { result: CompletionResult; query: string } | null {
  // A valid zone (e.g. just clicked on it): show the whole list, current one first.
  // Otherwise the value is being edited, so search by what's there now.
  const query = typed ?? (getTimezones().includes(target.value) ? "" : target.value);
  const tokens = searchTokens(query.replace(/[/_]/g, " "));
  const now = new Date();
  // Also match with spaces ignored, so "NewYork" finds New_York
  const compact = (text: string) => text.replace(/\s+/g, "");
  let zones = getTimezones().filter((z) => tokens.every((t) => timezoneSearchText(z).includes(t) || compact(timezoneSearchText(z)).includes(t)));
  if (!zones.length && query) {
    // Still nothing (a typo like America/NewYrok): offer the closest spellings
    const wanted = compact(query.toLowerCase().replace(/[/_]/g, " "));
    zones = getTimezones()
      .map((z) => ({ z, d: editDistance(wanted, compact(z.toLowerCase().replace(/[/_]/g, " "))) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 15)
      .map((x) => x.z);
  }
  if (tokens.length) {
    // Whole-word matches first ("ist" -> India), then word starts ("new y" -> New_York), then the rest
    zones = sortByRank(zones, (z) => {
      const words = timezoneSearchText(z).split(" ");
      if (tokens.every((t) => words.includes(t))) return 0;
      if (tokens.every((t) => words.some((w) => w.startsWith(t)))) return 1;
      return 2;
    });
  }
  if (target.value && zones.includes(target.value)) zones = [target.value, ...zones.filter((z) => z !== target.value)];
  if (!zones.length) return null;

  const options: MenuOption[] = zones.map((zone) => ({
    kind: "timezone",
    label: zone,
    apply: zone,
    meta: cachedTimezoneDetail(zone, now),
    current: zone === target.value,
  }));
  return { result: { from: target.valueFrom, to: target.valueTo, options, filter: false }, query };
}

function formatResult(target: PickerTarget, typed: string | null): { result: CompletionResult; query: string } | null {
  const query = typed ?? (DATE_FORMAT_PRESETS.some((p) => p.format === target.value) ? "" : target.value);
  const tokens = searchTokens(query);
  const now = new Date();
  const zone = target.timezone && isKnownTimezone(target.timezone) ? target.timezone : undefined;

  const presets = DATE_FORMAT_PRESETS.slice();
  if (target.value && !presets.some((p) => p.format === target.value)) presets.unshift({ format: target.value, name: "Current format" });
  const withPreview = presets.map((p) => ({ ...p, preview: formatMomentPreview(p.format, now, zone) }));
  // A format that isn't one of ours (often a broken one): keep every format on offer, closest first
  const wanted = query.toLowerCase();
  let list = query
    ? withPreview
        .map((p) => ({ p, d: p.format === target.value ? -1 : editDistance(wanted, p.format.toLowerCase()) }))
        .sort((a, b) => a.d - b.d)
        .map((x) => x.p)
    : withPreview.filter((p) => tokens.every((t) => `${p.format} ${p.name} ${p.preview}`.toLowerCase().includes(t)));
  if (target.value) list = [...list.filter((p) => p.format === target.value), ...list.filter((p) => p.format !== target.value)];
  if (!list.length) return null;

  const options: MenuOption[] = list.map((p) => ({
    kind: "format",
    label: p.preview,
    apply: p.format,
    description: p.name,
    meta: p.format,
    current: p.format === target.value,
  }));
  return { result: { from: target.valueFrom, to: target.valueTo, options, filter: false }, query };
}

/** Variable groups for an object helper: those this editor knows (all when it lists none), current first */
function objectResult(target: PickerTarget, typed: string | null, roots: string[], allGroups: ObjectGroup[]): { result: CompletionResult; query: string } | null {
  const known = (name: string) => !roots.length || roots.includes(name) || roots.includes(name.replace(/_DATA$/, ""));
  const groups = allGroups.filter((g) => known(g.name));
  const current = groups.find((g) => g.name === target.value);
  // Clicked on a valid group: show them all. Otherwise search by what's there now.
  const query = typed ?? (current ? "" : target.value);
  const tokens = searchTokens(query.replace(/_/g, " "));
  let list = groups.filter((g) => tokens.every((t) => `${g.name.replace(/_/g, " ")} ${g.description}`.toLowerCase().includes(t)));
  if (current && !tokens.length) list = [current, ...list.filter((g) => g !== current)];
  if (!list.length) return null;
  const options: MenuOption[] = list.map((g) => ({
    kind: "object",
    label: g.name,
    apply: g.name,
    description: g.description,
    current: g === current,
  }));
  return { result: { from: target.valueFrom, to: target.valueTo, options, filter: false }, query };
}

// ---- Closing tags and else ----

/** Block names still open at pos, innermost last ({{#if …}} without its {{/if}} yet) */
function openBlocksBefore(text: string): string[] {
  const stack: string[] = [];
  const re = /\{\{\{?~?\s*([#/^])\s*([A-Za-z_][\w-]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1] !== "/") stack.push(m[2]); // {{#x}} or inverse {{^x}}
    else {
      const at = stack.lastIndexOf(m[2]);
      if (at >= 0) stack.splice(at);
    }
  }
  return stack;
}

/**
 * Options for a closing tag ({{/…) or an {{else: the block to close or "else", never a whole snippet.
 * Null when the tag is neither, so the normal search runs.
 */
function structuralOptions(state: EditorState, tag: TagContext, query: string): MenuOption[] | null {
  const typed = query.trim();
  const closing = tag.triple ? "}}}" : "}}";
  const finish = (text: string) => (tag.closed ? text : `${text}${closing}`);
  const open = openBlocksBefore(state.sliceDoc(0, tag.from));
  if (typed.startsWith("/")) {
    const name = typed.slice(1).trim().toLowerCase();
    return open
      .slice()
      .reverse()
      .filter((block, i, all) => all.indexOf(block) === i && block.toLowerCase().startsWith(name))
      .map((block) => ({ kind: "suggestion", label: `/${block}`, apply: finish(`/${block}`), description: `Closes the {{#${block}}} block` }));
  }
  if (typed.length >= 2 && "else".startsWith(typed) && /^[a-z]+$/.test(typed) && open.length) {
    const block = open[open.length - 1];
    return [{ kind: "suggestion", label: "else", apply: finish("else"), description: `The text after it shows when the {{#${block}}} check is false` }];
  }
  return null;
}

// ---- The completion source ----

function categoriesOf(items: EditorSuggestion[]): string[] {
  const categories: string[] = [];
  for (const s of items) if (s.category && !categories.includes(s.category)) categories.push(s.category);
  return categories;
}

export function createCompletionSource(suggestions: EditorSuggestion[]) {
  const categories = categoriesOf(suggestions);
  const variables = suggestions.filter(isVariableSuggestion);
  const variableCategories = categoriesOf(variables);
  const roots = Array.from(new Set(variables.map((v) => v.value.trim().split(".")[0])));
  // Editors that list helper functions (not only variables) also get helper suggestions inside ( )
  const hasHelpers = suggestions.some((s) => s.type === "function");

  return (context: CompletionContext): CompletionResult | null => {
    const { state, pos } = context;
    const line = state.doc.lineAt(pos);
    const remember = (st: MenuState) => context.view && menuStates.set(context.view, st);
    const typed = state.field(menuSearchField, false) ?? null;
    const config = state.facet(templateConfigFacet);

    const picker = findPickerTarget(line.text, line.from, pos, config);
    if (picker) {
      const res =
        picker.kind === "timezone"
          ? timezoneResult(picker, typed)
          : picker.kind === "format"
            ? formatResult(picker, typed)
            : objectResult(picker, typed, roots, config.objectGroups);
      if (res) remember({ mode: picker.kind, query: res.query, count: res.result.options.length, categories: [], active: null });
      return res ? res.result : null;
    }

    const variable = findVariableTarget(state, pos, roots);
    if (variable) {
      const current = variables.find((v) => v.value === variable.value);
      // Clicked on a valid variable: show them all, current first. Otherwise search by what's typed.
      const query = typed ?? (current ? "" : variable.value);
      const tokens = searchTokens(query);
      const activeVar = state.field(categoryField, false) ?? null;
      const pool = activeVar ? variables.filter((v) => v.category === activeVar) : variables;
      let list = tokens.length ? sortByRank(pool, (v) => rankSuggestion(v, query, tokens)) : pool;
      if (!list.length && query) {
        // A typo like CONTACT.nmae: offer that group's variables, closest spelling first
        const root = query.split(".")[0].toLowerCase();
        list = pool
          .filter((v) => v.value.split(".")[0].toLowerCase() === root)
          .map((v) => ({ v, d: editDistance(query.toLowerCase(), v.value.toLowerCase()) }))
          .sort((a, b) => a.d - b.d)
          .map((x) => x.v);
      }
      const groupedVars = !tokens.length && !activeVar && variableCategories.length > 1;
      // The current variable comes first (and its group, when grouped), so Enter keeps it
      if (current && !tokens.length) list = [current, ...list.filter((v) => v !== current)];
      const sectionRank = (category?: string) =>
        current && category === current.category ? -1 : category ? variableCategories.indexOf(category) : variableCategories.length;
      const options: MenuOption[] = list.map((v) => ({
        kind: "variable",
        label: v.label || v.value,
        apply: `${v.value}${variable.close}`,
        description: v.description,
        badge: groupedVars || activeVar ? undefined : v.category,
        current: v === current,
        section: groupedVars ? { name: v.category || "Other", rank: sectionRank(v.category) } : undefined,
      }));
      remember({ mode: "variable", query, count: options.length, categories: variableCategories, active: activeVar });
      if (!options.length) return null;
      return { from: variable.from, to: variable.to, options, filter: false };
    }

    // At the start of a ( … ) inside a tag: offer the helpers that give a value there
    const sub = hasHelpers && config.subexpressionHelpers.length ? findSubexpressionAt(line.text, line.from, pos) : null;
    const typedName = sub ? state.sliceDoc(sub.contentFrom, pos).match(/^(\s*)([A-Za-z_]\w*)?$/) : null;
    if (sub && typedName) {
      const nameFrom = sub.contentFrom + typedName[1].length;
      const nameTo = pos + (state.sliceDoc(pos, sub.contentTo).match(/^\w*/) || [""])[0].length;
      // No ) yet, like {{#eq (day'Sunday'}}: what follows belongs to the outer helper, so insert the
      // whole example with its ) right after the name (and a space before what follows)
      const parenClosed = state.sliceDoc(sub.contentTo, sub.contentTo + 1) === ")";
      const after = state.sliceDoc(nameTo, nameTo + 1);
      const closeParen = parenClosed ? "" : `)${after && !/\s/.test(after) ? " " : ""}`;
      // Already has values after the name: only swap the name. Empty ( ): insert a whole example
      const hasValues = parenClosed && state.sliceDoc(nameTo, sub.contentTo).trim().length > 0;
      // Empty () stuck to the next value, like ()'Sunday': also replace the ) to add a space after it
      const afterParen = parenClosed ? state.sliceDoc(sub.contentTo + 1, sub.contentTo + 2) : "";
      const spaceAfter = parenClosed && !hasValues && afterParen !== "" && !/[\s)}]/.test(afterParen);
      const query = typed ?? (typedName[2] || "");
      const tokens = searchTokens(query);
      // A few letters are the start of a name (g -> gt); longer searches also look in the descriptions
      const name = query.trim().toLowerCase();
      const list = sortByRank(
        config.subexpressionHelpers.filter((h) =>
          name.length < 3 ? h.name.toLowerCase().startsWith(name) : tokens.every((t) => `${h.name} ${h.description}`.toLowerCase().includes(t))
        ),
        (h) => (h.name.toLowerCase().startsWith(name) ? 0 : 1)
      );
      const options: MenuOption[] = list.map((h) => ({
        kind: "helper",
        label: h.name,
        apply: hasValues ? h.name : `${h.snippet}${spaceAfter ? ") " : closeParen}`,
        description: h.description,
        meta: hasValues ? undefined : `(${h.snippet})`,
      }));
      remember({ mode: "helper", query, count: options.length, categories: [], active: null });
      const to = hasValues || !parenClosed ? nameTo : spaceAfter ? sub.contentTo + 1 : sub.contentTo;
      if (options.length) return { from: nameFrom, to, options, filter: false };
    }

    const tag = findTagContext(state, pos);
    if (!tag) return null;

    const query = typed ?? state.sliceDoc(tag.from, pos);
    // {{/… and {{else: offer only the closing tag or else, so Enter can't drop a new snippet inside them
    const structural = typed === null ? structuralOptions(state, tag, query) : null;
    if (structural) {
      remember({ mode: "suggestion", query, count: structural.length, categories: [], active: null });
      return structural.length ? { from: tag.from, to: tag.to, options: structural, filter: false } : null;
    }
    const tokens = searchTokens(query);
    const active = state.field(categoryField, false) ?? null;
    const pool = active ? suggestions.filter((s) => s.category === active) : suggestions;
    const list = tokens.length ? sortByRank(pool, (s) => rankSuggestion(s, query, tokens)) : pool;
    const grouped = !tokens.length && !active && categories.length > 1;

    const options: MenuOption[] = list.map((s) => {
      // In {{{ … }}} the snippet's own outer braces are already there
      const value = tag.triple ? s.value.replace(/^\{/, "").replace(/\}$/, "") : s.value;
      const closing = tag.triple ? "}}}" : "}}";
      return {
        kind: "suggestion",
        label: s.label || s.value,
        apply: tag.closed ? value : `${value}${closing}`,
        description: s.description,
        link: s.link,
        badge: grouped || active ? undefined : s.category,
        section: grouped ? { name: s.category || "Other", rank: s.category ? categories.indexOf(s.category) : categories.length } : undefined,
      };
    });

    remember({ mode: "suggestion", query, count: options.length, categories, active });
    if (!options.length) return null;
    return { from: tag.from, to: tag.to, options, filter: false };
  };
}

// ---- Rendering ----

/** One row of the dropdown (plain DOM; no React root per row) */
export function renderMenuOption(completion: Completion): Node {
  const option = completion as MenuOption;
  const row = document.createElement("div");
  row.className = `cm-suggestion-item cm-suggestion-${option.kind || "suggestion"}${option.current ? " cm-suggestion-current" : ""}`;

  const left = row.appendChild(document.createElement("div"));
  left.className = "cm-suggestion-left";
  const label = left.appendChild(document.createElement("div"));
  label.className = "cm-suggestion-label";
  label.textContent = option.label;
  if (option.current) {
    const tag = label.appendChild(document.createElement("span"));
    tag.className = "cm-suggestion-current-tag";
    tag.textContent = "current";
  }
  if (option.description) {
    const desc = left.appendChild(document.createElement("div"));
    desc.className = "cm-suggestion-description";
    desc.textContent = option.description;
  }

  if (option.meta || option.badge || option.link) {
    const right = row.appendChild(document.createElement("div"));
    right.className = "cm-suggestion-right";
    if (option.meta) {
      const meta = right.appendChild(document.createElement("span"));
      meta.className = "cm-suggestion-meta";
      meta.textContent = option.meta;
    }
    if (option.badge) {
      const badge = right.appendChild(document.createElement("span"));
      badge.className = "cm-suggestion-badge";
      badge.textContent = option.badge;
    }
    if (option.link) {
      const link = right.appendChild(document.createElement("a"));
      link.href = option.link;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Docs";
      link.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      link.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        window.open(option.link, "_blank", "noopener,noreferrer");
      });
    }
  }
  return row;
}

// ---- Header with the search field and category chips ----

const SEARCH_ICON =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';

const PLACEHOLDERS: Record<OptionKind, string> = {
  suggestion: "Search variables and helpers…",
  variable: "Search variables…",
  timezone: "Search time zones (city, country, EST, IST…)",
  format: "Search date formats…",
  object: "Search variable groups…",
  helper: "Search helpers…",
};

export const menuHeaderPlugin = ViewPlugin.fromClass(
  class {
    frame = 0;
    constructor(readonly view: EditorView) {}

    update(update: ViewUpdate) {
      // Forget the category and the typed search once the dropdown closes, so it opens fresh next time
      if (completionStatus(update.state) === null && (update.state.field(categoryField, false) || update.state.field(menuSearchField, false) !== null)) {
        setTimeout(() => {
          if (this.view.dom.isConnected) this.view.dispatch({ effects: [setCategoryEffect.of(null), setMenuSearchEffect.of(null)] });
        }, 0);
      }
      // The search field closed with the dropdown: give the typing back to the editor
      if (completionStatus(update.state) === null && completionStatus(update.startState) !== null && this.searchFocused) {
        this.searchFocused = false;
        this.view.focus();
      }
      cancelAnimationFrame(this.frame);
      this.frame = requestAnimationFrame(() => this.sync());
    }

    searchFocused = false;

    /** The search field: a real input, so the list can be searched without touching the text */
    buildSearch(header: HTMLElement): HTMLElement {
      const search = header.appendChild(document.createElement("div"));
      search.className = "cm-menu-search";
      search.innerHTML = SEARCH_ICON;
      const input = search.appendChild(document.createElement("input"));
      input.className = "cm-menu-input";
      input.type = "text";
      input.spellcheck = false;
      input.autocomplete = "off";
      input.setAttribute("aria-label", "Search");
      const count = search.appendChild(document.createElement("span"));
      count.className = "cm-menu-count";

      input.addEventListener("focus", () => {
        this.searchFocused = true;
        input.select();
      });
      input.addEventListener("blur", () => (this.searchFocused = false));
      input.addEventListener("input", () => {
        this.view.dispatch({ effects: setMenuSearchEffect.of(input.value) });
        startCompletion(this.view);
      });
      input.addEventListener("keydown", (e) => {
        const view = this.view;
        let handled = true;
        if (e.key === "ArrowDown") moveCompletionSelection(true)(view);
        else if (e.key === "ArrowUp") moveCompletionSelection(false)(view);
        else if (e.key === "PageDown") moveCompletionSelection(true, "page")(view);
        else if (e.key === "PageUp") moveCompletionSelection(false, "page")(view);
        else if (e.key === "Enter" || e.key === "Tab") {
          acceptCompletion(view);
          view.focus();
        } else if (e.key === "Escape") {
          closeCompletion(view);
          view.focus();
        } else handled = false;
        if (handled) {
          e.preventDefault();
          e.stopPropagation();
        }
      });
      return search;
    }

    sync() {
      const tooltip = this.view.dom.querySelector(".cm-tooltip-autocomplete");
      const state = menuStates.get(this.view);
      if (!tooltip || !state) return;

      let header = tooltip.querySelector(":scope > .cm-menu-header") as HTMLElement | null;
      if (!header) {
        header = document.createElement("div");
        header.className = "cm-menu-header";
        // Keep the focus (and the typing) in the editor, except for the search field
        header.addEventListener("mousedown", (e) => {
          if (!(e.target as HTMLElement).closest(".cm-menu-input")) e.preventDefault();
        });
        header.addEventListener("click", (e) => {
          const arrow = (e.target as HTMLElement).closest("[data-scroll]") as HTMLElement | null;
          if (arrow) {
            const chips = header?.querySelector(".cm-menu-chips");
            chips?.scrollBy({ left: Number(arrow.dataset.scroll) * 160, behavior: "smooth" });
            return;
          }
          const chip = (e.target as HTMLElement).closest("[data-category]") as HTMLElement | null;
          if (!chip) return;
          const category = chip.dataset.category || null;
          this.view.dispatch({ effects: setCategoryEffect.of(category) });
          startCompletion(this.view);
        });
        // A mouse wheel scrolls the chip row sideways
        header.addEventListener(
          "wheel",
          (e) => {
            const chips = (e.target as HTMLElement).closest(".cm-menu-chips") as HTMLElement | null;
            if (!chips || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
            chips.scrollLeft += e.deltaY;
            e.preventDefault();
          },
          { passive: false }
        );
        tooltip.insertBefore(header, tooltip.firstChild);
      }

      const key = JSON.stringify(state);
      if (header.dataset.key === key) return;
      header.dataset.key = key;

      // Rebuilding the header would jump the chip row back to the start
      const previousScroll = header.querySelector(".cm-menu-chips")?.scrollLeft || 0;
      // The search field stays (rebuilding it would drop the focus while typing); the rest is rebuilt
      const search = (header.querySelector(":scope > .cm-menu-search") as HTMLElement | null) || this.buildSearch(header);
      for (const child of Array.from(header.children)) if (child !== search) child.remove();
      const input = search.querySelector(".cm-menu-input") as HTMLInputElement;
      input.placeholder = PLACEHOLDERS[state.mode];
      if (document.activeElement !== input) input.value = state.query.trim();
      (search.querySelector(".cm-menu-count") as HTMLElement).textContent = `${state.count}`;

      if ((state.mode === "suggestion" || state.mode === "variable") && state.categories.length > 1) {
        const row = header.appendChild(document.createElement("div"));
        row.className = "cm-menu-chips-row";
        const left = row.appendChild(document.createElement("button"));
        left.type = "button";
        left.className = "cm-menu-chips-arrow cm-menu-chips-arrow-left";
        left.dataset.scroll = "-1";
        left.setAttribute("aria-label", "Scroll categories left");
        left.textContent = "‹";
        const chips = row.appendChild(document.createElement("div"));
        chips.className = "cm-menu-chips";
        for (const category of [null, ...state.categories]) {
          const chip = chips.appendChild(document.createElement("button"));
          chip.type = "button";
          chip.className = `cm-menu-chip${state.active === category ? " cm-menu-chip-active" : ""}`;
          chip.dataset.category = category || "";
          chip.textContent = category || "All";
        }
        const right = row.appendChild(document.createElement("button"));
        right.type = "button";
        right.className = "cm-menu-chips-arrow cm-menu-chips-arrow-right";
        right.dataset.scroll = "1";
        right.setAttribute("aria-label", "Scroll categories right");
        right.textContent = "›";

        // Show an arrow only when there's more to see on that side
        const updateArrows = () => {
          left.hidden = chips.scrollLeft <= 1;
          right.hidden = chips.scrollLeft + chips.clientWidth >= chips.scrollWidth - 1;
        };
        chips.addEventListener("scroll", updateArrows);
        chips.scrollLeft = previousScroll;
        const activeChip = chips.querySelector(".cm-menu-chip-active") as HTMLElement | null;
        if (activeChip && (activeChip.offsetLeft < chips.scrollLeft || activeChip.offsetLeft + activeChip.offsetWidth > chips.scrollLeft + chips.clientWidth)) {
          chips.scrollLeft = activeChip.offsetLeft - 24;
        }
        updateArrows();
      } else if (state.mode !== "suggestion" && state.mode !== "variable") {
        const hint = header.appendChild(document.createElement("div"));
        hint.className = "cm-menu-hint";
        hint.textContent =
          state.mode === "timezone"
            ? "Type to filter, Enter to pick"
            : state.mode === "object"
              ? "Prints the whole group as JSON"
              : state.mode === "helper"
                ? "Helpers that give a value inside ( )"
                : "Preview uses the tag's time zone";
      }
    }

    destroy() {
      cancelAnimationFrame(this.frame);
    }
  }
);

/** Open a picker when the user clicks on a variable, or on a timezone='…' / format='…' value */
export const openPickerOnClick = EditorView.updateListener.of((update) => {
  if (!update.selectionSet || update.docChanged) return;
  if (!update.transactions.some((tr) => tr.isUserEvent("select.pointer"))) return;
  const { head, empty } = update.state.selection.main;
  if (!empty) return; // selecting text, not clicking
  const line = update.state.doc.lineAt(head);
  const config = update.state.facet(templateConfigFacet);
  if (findPickerTarget(line.text, line.from, head, config) || findVariableTarget(update.state, head, config.variableRoots)) {
    setTimeout(() => startCompletion(update.view), 0);
  }
});
