// Checks the {{ }} tags while the user types and underlines the broken ones.
// A single broken tag (for example a {{#if}} without {{/if}}) stops Handlebars from compiling
// the whole text, so these are worth catching in the editor.

import { EditorState, Facet, Prec, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { blankStrings, hasKnownRoot, innermostCall, objectArgument, ownArguments, ownValue, PickerRules, scanTags, takesFormat, tagArguments, tagCalls, tagHelperName, tagNamedArguments, tagPositionalArguments, tagVariables, TemplateTag } from "./templateTags";
import { formatMomentPreview, isKnownTimezone, ObjectGroup, SubexpressionHelper } from "./pickers";

export interface TemplateIssue {
  from: number;
  to: number;
  severity: "error" | "warning";
  message: string;
}

/**
 * What the editor should know about the helpers your template engine registers. Everything is optional:
 * without rules the editor only checks plain Handlebars (blocks, quotes, brackets, variable names).
 */
export interface TemplateRules {
  /**
   * Helpers your engine runs besides the Handlebars built-ins (if, unless, each, with, lookup, log).
   * When given, any other helper name is underlined as unknown.
   */
  helpers?: string[];
  /**
   * Helpers that read only name='value' options, with the options each reads, e.g.
   * { date: ["format", "timezone"] }. Other options, and plain values, are underlined as ignored.
   */
  namedOptionHelpers?: Record<string, string[]>;
  /** Helpers whose timezone='…' / format='…' values get the time zone and date format pickers and checks */
  dateHelpers?: string[];
  /** The format a date helper uses when none is given (moment.js tokens), shown in messages */
  defaultDateFormat?: string;
  /** Helpers that take a whole variable group, like {{{json user}}}: the group gets a picker */
  objectHelpers?: string[];
  /** The groups offered in that picker */
  objectGroups?: ObjectGroup[];
  /** Variable groups whose fields can't all be listed (they come from the user's own data), so any field is allowed */
  openGroups?: string[];
  /** Helpers offered inside an empty ( ), like {{#if (eq …)}} */
  subexpressionHelpers?: SubexpressionHelper[];
  /**
   * Helpers that can wrap text as {{#name …}}…{{/name}}, besides the Handlebars built-ins (if, unless, each, with).
   * When given, a block opened with any other helper is underlined: such a helper only gives back a value, so the
   * block prints that value instead of the text inside.
   */
  blockHelpers?: string[];
  /**
   * Helpers that give back true or false, like and, or, not. Used in a block by mistake, the message tells the
   * user to write {{#if (name …)}}…{{/if}} instead of removing the #.
   */
  conditionHelpers?: string[];
}

export interface TemplateConfig extends PickerRules {
  /** Turn the underlines off */
  validate: boolean;
  /** Variable roots from the suggestions, e.g. CONTACT, FLOW (used for the case check) */
  variableRoots: string[];
  /** Helpers that take positional values, with an example of correct use */
  positionalHelpers: Record<string, string>;
  /** Every variable in the suggestions, e.g. CONTACT.email (to catch typos) */
  knownVariables: string[];
  /** Groups whose fields aren't all listed, so any field is allowed */
  openRoots: string[];
  /** Helper names the template engine runs */
  knownHelpers: string[];
  /** True when the rules list every helper, so other names can be flagged as unknown */
  strictHelpers: boolean;
  defaultDateFormat?: string;
  objectGroups: ObjectGroup[];
  subexpressionHelpers: SubexpressionHelper[];
  /** Helpers that can wrap text in a block; null when the rules don't say, so blocks aren't checked */
  blockHelpers: string[] | null;
  /** Helpers that give back true or false */
  conditionHelpers: string[];
}

// Helpers built into Handlebars
const BUILTIN_HELPERS = ["if", "unless", "each", "with", "lookup", "log"];
// The built-ins that wrap text in a block
const BUILTIN_BLOCK_HELPERS = ["if", "unless", "each", "with"];

const DEFAULT_CONFIG: TemplateConfig = {
  validate: true,
  variableRoots: [],
  positionalHelpers: {},
  knownVariables: [],
  openRoots: [],
  knownHelpers: BUILTIN_HELPERS,
  strictHelpers: false,
  dateHelpers: [],
  objectHelpers: [],
  namedOptionHelpers: {},
  objectGroups: [],
  subexpressionHelpers: [],
  blockHelpers: null,
  conditionHelpers: [],
};

export const templateConfigFacet = Facet.define<TemplateConfig, TemplateConfig>({
  combine: (values) => (values.length ? values[values.length - 1] : DEFAULT_CONFIG),
});

/** Build the validator's knowledge from the editor suggestions and the template rules */
export function buildTemplateConfig(suggestions: Array<{ value: string; type?: string }>, validate: boolean, rules: TemplateRules = {}): TemplateConfig {
  const roots = new Set<string>();
  const positionalHelpers: Record<string, string> = {};
  const knownVariables: string[] = [];
  const openRoots = new Set(rules.openGroups || []);
  const namedOptionHelpers = rules.namedOptionHelpers || {};
  const isNamedOnly = (name: string) => ownValue(namedOptionHelpers, name) !== undefined;
  const knownHelpers = new Set([...BUILTIN_HELPERS, ...(rules.helpers || []), ...Object.keys(namedOptionHelpers), ...(rules.blockHelpers || []), ...(rules.conditionHelpers || [])]);
  for (const s of suggestions) {
    const value = (s.value || "").trim();
    const path = value.match(/^([A-Za-z_]\w*)\.\S/);
    if (path && s.type !== "function") {
      roots.add(path[1]);
      knownVariables.push(value);
      // A placeholder like FLOW.your_variable or FLOW.{name} means any field is fine there
      if (/your_|\{|\}/.test(value)) openRoots.add(path[1]);
      continue;
    }
    // A signature written as documentation, like "eq(a, b)" or "date(date, format, timezone)": it names a
    // helper but isn't a snippet, so it says nothing about how the helper takes its values
    const signature = value.match(/^([A-Za-z_][\w ]*?)\s*\(.*\)$/);
    if (signature) {
      if (!signature[1].includes(" ")) knownHelpers.add(signature[1]);
      continue;
    }
    if (s.type === "function" || /\s/.test(value)) {
      const inner = value.replace(/^\{/, "").replace(/\}$/, ""); // "{json user}" (triple-brace snippet)
      const name = tagHelperName(inner);
      if (name) knownHelpers.add(name);
      if (/\w\s*=\s*['"]/.test(value)) continue; // helpers that really take name='…'
      // Built-ins have their own name='value' options (if/unless read includeZero=true)
      if (!name || isNamedOnly(name) || BUILTIN_HELPERS.includes(name)) continue;
      positionalHelpers[name] = value.includes("}}") || inner !== value ? "" : `{{${value}}}`;
      // Helpers used inside #if, like (and a b), take plain values too
      const subRe = /\(([A-Za-z_]\w*)\s/g;
      let sub: RegExpExecArray | null;
      while ((sub = subRe.exec(inner)) !== null) {
        if (ownValue(positionalHelpers, sub[1]) === undefined && !isNamedOnly(sub[1]) && !BUILTIN_HELPERS.includes(sub[1])) positionalHelpers[sub[1]] = "";
      }
    }
  }
  return {
    validate,
    variableRoots: Array.from(roots),
    positionalHelpers,
    knownVariables,
    openRoots: Array.from(openRoots),
    knownHelpers: Array.from(knownHelpers),
    strictHelpers: !!rules.helpers,
    dateHelpers: rules.dateHelpers || [],
    defaultDateFormat: rules.defaultDateFormat,
    objectHelpers: rules.objectHelpers || [],
    namedOptionHelpers,
    objectGroups: rules.objectGroups || [],
    subexpressionHelpers: rules.subexpressionHelpers || [],
    blockHelpers: rules.blockHelpers || null,
    conditionHelpers: rules.conditionHelpers || [],
  };
}

/**
 * Why {{#name …}} (or the inverse section {{^name …}}) can't wrap text, or null when it can. Only checked when the
 * rules list the block helpers, and only for helpers the editor knows (an unknown name gets its own message).
 */
function notABlockMessage(name: string, sign: "#" | "^", config: TemplateConfig): string | null {
  if (!config.blockHelpers || BUILTIN_BLOCK_HELPERS.includes(name) || config.blockHelpers.includes(name) || !config.knownHelpers.includes(name)) return null;
  if (config.conditionHelpers.includes(name)) {
    const fix = sign === "^" ? `To show the text only when it's false, write {{#unless (${name} …)}}…{{/unless}}.` : `To show the text only when it's true, write {{#if (${name} …)}}…{{/if}}.`;
    return `{{${sign}${name} …}} can't wrap text: ${name} only gives back true or false, so this block prints that instead of the text inside. ${fix}`;
  }
  return `{{${sign}${name} …}} can't wrap text: ${name} only gives back a value, so this block prints that value instead of the text inside. To print the value, write {{${name} …}} without the ${sign} and remove {{/${name}}}.`;
}

/** The sign that opens a block in a tag's trimmed content ({{#x}}, or the inverse section {{^x}}), or null */
function blockSign(trimmed: string): "#" | "^" | null {
  if (trimmed.startsWith("#")) return "#";
  // A bare {{^}} is an else
  if (trimmed.startsWith("^") && trimmed.slice(1).trim()) return "^";
  return null;
}

/**
 * The {{#name …}} blocks in a text whose helper can't wrap text (see TemplateRules.blockHelpers), with the
 * message the editor shows for each. For checking a text outside the editor, for example before saving it.
 * Pass the editor's suggestions too when they name helpers that the rules don't, so both find the same blocks.
 */
export function findInvalidBlocks(text: string, rules: TemplateRules = {}, suggestions: Array<{ value: string; type?: string }> = []): TemplateIssue[] {
  const config = buildTemplateConfig(suggestions, true, rules);
  const spots = new Set<string>();
  for (const tag of scanTags(text)) {
    if (!tag.closed) continue;
    if (text[tag.from - 1] === "\\" && text[tag.from - 2] !== "\\") continue; // \{{ … }} is plain text
    const trimmed = tag.content.trim().replace(/^~|~$/g, "").trim();
    const sign = blockSign(trimmed);
    if (sign && notABlockMessage(tagHelperName(trimmed), sign, config)) spots.add(`${tag.from}:${tag.to}`);
  }
  if (!spots.size) return [];
  // The editor's message for each of those tags, so Save says what hovering it says (it may be a worse
  // problem on the same tag, like a missing {{/x}})
  return findTemplateIssues(text, config, -1).filter((issue) => spots.has(`${issue.from}:${issue.to}`));
}

/** Number of single-letter edits between two words (for "did you mean") */
export function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = temp;
    }
  }
  return row[b.length];
}

/** The closest known name, if it's only a small typo away */
function closestMatch(word: string, candidates: string[]): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;
  const lower = word.toLowerCase();
  for (const c of candidates) {
    const d = editDistance(lower, c.toLowerCase());
    if (d < bestDistance) {
      best = c;
      bestDistance = d;
    }
  }
  // Short words get 2 edits ("adn" -> and), longer ones up to 3
  return best && bestDistance <= Math.min(3, Math.max(2, Math.floor(word.length / 4))) ? best : null;
}

// moment.js format codes; any other letter is printed as it is
const MOMENT_TOKENS = /\[[^\]]*]|YYYYYY|YYYY|YY|Y|Qo|Q|MMMM|MMM|MM|Mo|M|DDDD|DDDo|DDD|DD|Do|D|dddd|ddd|dd|do|d|E|e|ww|wo|w|WW|Wo|W|gggg|gg|GGGG|GG|A|a|HH|H|hh|h|kk|k|mm|m|ss|s|S+|zz|z|ZZ|Z|X|x|LTS|LT|LLLL|LLL|LL|L|llll|lll|ll|l|N+/g;

/** Letters in a date format that aren't format codes (they'd be printed as they are) */
function strayFormatLetters(format: string): string[] {
  const rest = format.replace(MOMENT_TOKENS, " ");
  return Array.from(new Set(rest.match(/[A-Za-z]/g) || []));
}

// What each format code shows, to spot the same part twice
const TOKEN_UNITS: Array<[RegExp, string]> = [
  [/^Y+$/, "year"],
  [/^Q/, "quarter"],
  [/^M/, "month"],
  [/^D(D|o)?$/, "day of the month"],
  [/^DDD/, "day of the year"],
  [/^(d|E|e)/, "weekday"],
  [/^(w|W)/, "week"],
  [/^(g|G)/, "week year"],
  [/^(A|a)$/, "am/pm"],
  [/^(H|k)/, "hour"],
  [/^h/, "hour"],
  [/^m/, "minute"],
  [/^s/, "second"],
];
// Fixed-width numbers can sit next to each other on purpose (YYYYMMDD, HHmm)
const FIXED_WIDTH = /^(YYYY|YY|MM|DD|DDDD|HH|hh|kk|mm|ss|ww|WW|gggg|gg|GGGG|GG|S+)$/;

/** Mistakes in a moment.js format that still "work" but print something odd */
export function formatProblems(format: string): string[] {
  const problems: string[] = [];
  const tokens: Array<{ code: string; from: number; to: number }> = [];
  const re = new RegExp(MOMENT_TOKENS.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(format)) !== null) {
    if (!m[0].startsWith("[")) tokens.push({ code: m[0], from: m.index, to: m.index + m[0].length });
  }

  // Codes written right next to each other: MMDo prints "121st"
  for (let i = 1; i < tokens.length; i++) {
    const a = tokens[i - 1];
    const b = tokens[i];
    if (a.to === b.from && !(FIXED_WIDTH.test(a.code) && FIXED_WIDTH.test(b.code))) {
      problems.push(`${a.code} and ${b.code} run together, so they print as one word. Add a space or separator between them.`);
    }
  }

  // A month number next to a day with only a space between: "M Do" prints "12 1st"
  const isMonthNumber = (code: string) => /^MM?$/.test(code);
  const isDayNumber = (code: string) => /^(DD?|Do)$/.test(code);
  for (let i = 1; i < tokens.length; i++) {
    const a = tokens[i - 1];
    const b = tokens[i];
    const spaceOnly = /^\s+$/.test(format.slice(a.to, b.from));
    if (spaceOnly && ((isMonthNumber(a.code) && isDayNumber(b.code)) || (isDayNumber(a.code) && isMonthNumber(b.code)))) {
      const month = isMonthNumber(a.code) ? a.code : b.code;
      problems.push(`${month} prints the month as a number, so "${a.code} ${b.code}" reads like one number. Use MMM (Dec) or MMMM (December), or put / or - between them.`);
    }
  }

  // The same part twice, e.g. MM … MMMM (month twice)
  const seen = new Map<string, string>();
  for (const t of tokens) {
    const unit = TOKEN_UNITS.find(([pattern]) => pattern.test(t.code))?.[1];
    if (!unit) continue;
    const earlier = seen.get(unit);
    if (earlier && earlier !== t.code) problems.push(`The ${unit} appears twice (${earlier} and ${t.code}).`);
    else if (earlier) problems.push(`The ${unit} appears twice (${t.code}).`);
    seen.set(unit, t.code);
  }

  // Separators left behind after deleting a part: ", MMM YYYY" prints ", Dec 2026"
  const shape = format.replace(/\[[^\]]*]/g, "x"); // [text] counts as content
  const leading = shape.match(/^\s*([,.;:/|-]+)/);
  if (leading) problems.push(`It starts with "${leading[1]}", which is printed before the date. Remove it.`);
  const trailing = shape.match(/([,.;:/|-]+)\s*$/);
  if (trailing) problems.push(`It ends with "${trailing[1]}", which is printed after the date. Remove it.`);
  const doubled = shape.match(/([,;:/|-])\s*([,;:/|-])/);
  if (doubled) problems.push(`"${doubled[0]}" has two separators in a row, so something between them is missing.`);

  // A part that only makes sense together with another one: "Do YYYY" without a month prints "1st 2026"
  const has = (unit: string) => tokens.some((t) => TOKEN_UNITS.find(([pattern]) => pattern.test(t.code))?.[1] === unit);
  const codeOf = (unit: string) => tokens.find((t) => TOKEN_UNITS.find(([pattern]) => pattern.test(t.code))?.[1] === unit)?.code;
  if (has("day of the month") && !has("month")) problems.push(`There's a day (${codeOf("day of the month")}) but no month. Add MMMM (December) or MM (12).`);
  if (has("minute") && !has("hour")) problems.push(`There are minutes (${codeOf("minute")}) but no hour. Add h (12-hour) or H (24-hour).`);
  if (has("second") && !has("minute")) problems.push(`There are seconds (${codeOf("second")}) but no minutes. Add mm.`);
  if (has("am/pm") && !has("hour")) problems.push("There's am/pm (a) but no hour. Add h.");

  // 12-hour time without am/pm is ambiguous
  if (tokens.some((t) => /^hh?$/.test(t.code)) && !tokens.some((t) => /^(A|a)$/.test(t.code))) {
    problems.push("h is 12-hour time but there's no am/pm. Add a (am/pm) or use H for 24-hour time.");
  }

  // 24-hour time with am/pm prints "16:30 pm"
  if (tokens.some((t) => /^(HH?|kk?)$/.test(t.code)) && tokens.some((t) => /^(A|a)$/.test(t.code))) {
    problems.push("H is 24-hour time, so am/pm doesn't fit. Use h for 12-hour time, or remove a.");
  }

  // Plain words are the usual cause of the other problems ("at" contains the am/pm code a), so say this first
  const stray = strayFormatLetters(format);
  if (stray.length) {
    problems.unshift(`${stray.join(", ")} ${stray.length > 1 ? "aren't date codes" : "isn't a date code"}, so ${stray.length > 1 ? "they're" : "it's"} printed as is. Put plain words in [ ], like [at].`);
  }
  return problems;
}

/** True when a ' or " string in the tag is never closed ("O'Brien" is fine) */
function hasUnclosedQuote(content: string): boolean {
  let open: string | null = null;
  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (open) {
      if (c === open) open = null;
    } else if (c === "'" || c === '"') {
      open = c;
    }
  }
  return open !== null;
}

// Said on mistakes that stop Handlebars from compiling the text, so none of its {{ }} get filled in
const BREAKS_ALL = "Until this is fixed, none of the {{ }} tags in this text will work.";
// A missing helper only fails when its tag runs (a tag inside an {{else}} may not run every time)
const BREAKS_WHEN_RUN = "When this tag runs, none of the {{ }} tags in this text will work.";

/** `now` is the time used for format previews in messages: pass the same one to compare two checks */
export function findTemplateIssues(text: string, config: TemplateConfig, cursor: number, now: Date = new Date()): TemplateIssue[] {
  const issues: TemplateIssue[] = [];
  // notABlock: why the helper it was opened with can't wrap text (see notABlockMessage), or null
  const stack: Array<{ name: string; tag: TemplateTag; sawElse: boolean; notABlock: string | null }> = [];
  // An unclosed block breaks the whole text. When its helper can't wrap text either, say both: adding only the
  // missing {{/x}} would still print the helper's value
  const missingClose = (open: (typeof stack)[number]) =>
    open.notABlock ? `${open.notABlock} It's also missing {{/${open.name}}}.` : `Missing {{/${open.name}}} to close this block.`;
  const rootsLower = new Map(config.variableRoots.map((r) => [r.toLowerCase(), r]));
  const knownLower = new Map(config.knownVariables.map((v) => [v.toLowerCase(), v]));
  const isKnownHelper = (helper: string) => config.knownHelpers.includes(helper);

  for (const tag of scanTags(text)) {
    const cursorInside = cursor >= tag.from && cursor <= tag.to;
    // {{~ … ~}} only trims whitespace around the tag
    const trimmed = tag.content.trim().replace(/^~|~$/g, "").trim();
    const add = (severity: TemplateIssue["severity"], message: string, from = tag.from, to = tag.to) => {
      if (to > from) issues.push({ from, to, severity, message });
    };
    const breaksAll = (message: string, from = tag.from, to = tag.to) => add("error", `${message} ${BREAKS_ALL}`, from, to);

    // \{{ … }} is printed as plain text instead of being filled in
    if (text[tag.from - 1] === "\\" && text[tag.from - 2] !== "\\") {
      add("warning", `The \\ before {{ makes this print as plain text instead of its value. Remove the \\ unless you want the braces shown.`, tag.from - 1, tag.to);
      continue;
    }
    if (!tag.closed) {
      // Being typed right now: don't complain yet
      if (!cursorInside) breaksAll(`This tag isn't closed. Add ${tag.triple ? "}}}" : "}}"} at the end.`);
      continue;
    }
    if (!trimmed) {
      breaksAll("Empty tag. Put a variable or helper between the braces, or remove it.");
      continue;
    }
    if (trimmed.startsWith("!")) continue; // {{! comment }}

    const code = blankStrings(tag.content);
    if (hasUnclosedQuote(tag.content)) {
      breaksAll("A quote isn't closed in this tag.");
    } else if ((code.match(/\(/g) || []).length !== (code.match(/\)/g) || []).length) {
      breaksAll("The brackets ( ) in this tag don't match.");
    }

    // Blocks: {{#x}} … {{else}} … {{/x}}
    const name = tagHelperName(trimmed);
    const isElse = /^(else\b|\^$)/.test(trimmed);
    // {{#x}} opens a block, and so does an inverse section {{^x}} (a bare {{^}} is an else)
    if (trimmed.startsWith("#") || (trimmed.startsWith("^") && !isElse)) {
      if (!name) breaksAll("A block needs a helper name, like {{#if …}}.");
      else {
        // {{#and a b}}…{{/and}} prints "true" or "false", not the text inside
        const sign = blockSign(trimmed);
        const notABlock = sign ? notABlockMessage(name, sign, config) : null;
        if (notABlock) add("error", notABlock);
        stack.push({ name, tag, sawElse: false, notABlock });
      }
    } else if (trimmed.startsWith("/")) {
      const openIdx = stack.map((s) => s.name).lastIndexOf(name);
      if (openIdx !== -1) {
        // Anything opened after the matching block was never closed
        for (const open of stack.splice(openIdx + 1)) breaksAll(missingClose(open), open.tag.from, open.tag.to);
        stack.pop();
      } else if (stack.length) {
        // Opened and closed with different names, e.g. {{#e …}} … {{/eq}}: one of the two is a typo
        const open = stack.pop()!;
        const sign = /^~?\s*\^/.test(open.tag.content.trim()) ? "^" : "#"; // {{#x}} or inverse {{^x}}
        const fix =
          isKnownHelper(name) && !isKnownHelper(open.name)
            ? `Change {{${sign}${open.name}}} to {{${sign}${name}}}.`
            : isKnownHelper(open.name) && !isKnownHelper(name)
              ? `Change {{/${name}}} to {{/${open.name}}}.`
              : "Use the same name in both.";
        const message = `This block opens with {{${sign}${open.name}}} but closes with {{/${name}}}. ${fix}`;
        breaksAll(message, open.tag.from, open.tag.to);
        breaksAll(message);
      } else {
        breaksAll(`{{/${name}}} has no matching {{#${name}}} before it.`);
      }
    } else if (isElse) {
      const block = stack[stack.length - 1];
      if (!block) breaksAll("{{else}} only works inside a block, like {{#if …}} … {{else}} … {{/if}}.");
      else if (block.sawElse) breaksAll(`This {{#${block.name}}} block already has an {{else}}. Only the last part can be a plain {{else}}; use {{else if …}} before it for more choices.`);
      else if (trimmed === "else" || trimmed === "^") block.sawElse = true;
    }

    // Variables: wrong letter case and typos print nothing, so they're errors
    for (const v of tagVariables(tag)) {
      const [root, ...rest] = v.value.split(".");
      const correctRoot = rootsLower.get(root.toLowerCase());
      if (!correctRoot) continue; // not one of the variable groups we know about
      const typing = cursor >= v.from && cursor <= v.to;
      const exactCase = knownLower.get(v.value.toLowerCase());
      if (correctRoot !== root || (exactCase && exactCase !== v.value)) {
        add("error", `Variable names are case-sensitive, so this prints nothing. Use ${exactCase || [correctRoot, ...rest].join(".")}`, v.from, v.to);
        continue;
      }
      if (typing || config.openRoots.includes(root)) continue;
      if (!rest.join("").trim()) {
        add("error", `Pick a field after ${root}., like ${config.knownVariables.find((k) => k.startsWith(`${root}.`)) || `${root}.name`}`, v.from, v.to);
        continue;
      }
      // Known, or a field inside a known one (CONTACT.tags.0)
      if (config.knownVariables.some((k) => v.value === k || v.value.startsWith(`${k}.`))) continue;
      const guess = closestMatch(v.value, config.knownVariables.filter((k) => k.startsWith(`${root}.`)));
      if (guess) add("error", `Unknown variable ${v.value}, so it prints nothing. Did you mean ${guess}? Click it to pick one.`, v.from, v.to);
      else add("warning", `${v.value} isn't in the variable list. Check the spelling: if it doesn't exist, it prints nothing. Click it to pick one.`, v.from, v.to);
    }

    // Unknown helpers ({{uppercse …}}, {{#e …}}, (adn …), {{else iff …}}), when the rules list every helper
    if (config.strictHelpers && !trimmed.startsWith("/")) {
      const helpers: Array<{ name: string; at: number }> = [];
      const first = isElse ? code.match(/^\s*~?\s*else\s+([A-Za-z_]\w*)/) : code.match(/^\s*~?\s*[#^]?\s*([A-Za-z_]\w*)(?=\s|\(|~|$)/);
      // A lone word ({{username}}) is a value, not a helper; it's a helper when it has arguments or opens a block
      if (first && (isElse || trimmed.startsWith("#") || /\S\s+\S/.test(code.trim()))) helpers.push({ name: first[1], at: code.indexOf(first[1], isElse ? 4 : 0) });
      const subRe = /\(\s*([A-Za-z_]\w*)/g;
      let sub: RegExpExecArray | null;
      while ((sub = subRe.exec(code)) !== null) helpers.push({ name: sub[1], at: sub.index + sub[0].length - sub[1].length });
      for (const h of helpers) {
        const start = tag.contentFrom + h.at;
        if (isKnownHelper(h.name) || (cursor >= start && cursor <= start + h.name.length)) continue;
        const guess = closestMatch(h.name, config.knownHelpers);
        add("error", `Unknown helper "${h.name}".${guess ? ` Did you mean ${guess}?` : ""} ${BREAKS_WHEN_RUN}`);
      }
    }

    // Option checks run for the tag and for each ( … ) call inside it, like {{#eq (day timezone='…') 'Sunday'}}
    const calls = tagCalls(tag);
    const outer = { tag, name };
    for (const call of calls) {
      const name = call === outer.tag ? outer.name : tagHelperName(call.content);
      if (!name) continue;
      // Only this call's own arguments (positions match the text)
      const tag = ownArguments(call, calls);
      // name='value' arguments on a helper that only reads plain values in order
      const helperExample = ownValue(config.positionalHelpers, name);
      if (helperExample !== undefined) {
        for (const a of tagNamedArguments(tag)) {
          if (cursor >= a.from && cursor <= a.to) continue; // being typed
          add("error", `${name} doesn't read name='value' arguments, so it gets nothing.${helperExample ? ` Use plain values in order, like ${helperExample}` : " Pick it again from the {{ list to get the right form."}`, a.from, a.to);
        }
      }
      // Helpers that read only name='value' options (and date helpers): misspelled or unquoted options are silently ignored
      const options = ownValue(config.namedOptionHelpers, name);
      const isDateHelper = config.dateHelpers.includes(name);
      const defaultFormat = config.defaultDateFormat ? `the default format (${formatMomentPreview(config.defaultDateFormat, now)})` : "the default format";
      if (options || isDateHelper) {
        for (const a of tagNamedArguments(tag)) {
          if (cursor >= a.from && cursor <= a.to) continue; // being typed
          if (options && !options.includes(a.name)) {
            // A date helper without a format option (one that always prints the weekday, say): point to one that has it
            const withFormat = a.name === "format" && isDateHelper ? config.dateHelpers.find((h) => h !== name && takesFormat(config, h)) : undefined;
            if (withFormat) {
              add("error", `${name} has no format option, so it's ignored. Use {{${withFormat} format='…'}} to choose a format.`, a.from, a.to);
              continue;
            }
            const guess = closestMatch(a.name, options);
            const effect = !isDateHelper
              ? ""
              : guess === "format"
                ? ` and ${defaultFormat} is used`
                : guess === "timezone"
                  ? " and the default time zone is used"
                  : guess === "date"
                    ? " and the current date is used"
                    : "";
            add("error", `${name} has no "${a.name}" option, so it's ignored${effect}.${guess ? ` Did you mean ${guess}?` : ` It reads ${options.join(", ")}.`}`, a.from, a.to);
            continue;
          }
          if (!a.raw) {
            add("error", `${a.name}= has no value. Add one in quotes, or remove it.`, a.from, a.to);
          } else if (isDateHelper && (a.name === "format" || a.name === "timezone") && !/^['"(]/.test(a.raw) && !a.raw.includes(".")) {
            // format=dddd is read as a variable called "dddd", which is empty
            const fallback = a.name === "format" ? defaultFormat : "the default time zone";
            add("error", `${a.raw} needs quotes. Without them it's read as a variable name, comes out empty, and ${fallback} is used. Write ${a.name}='${a.raw}'.`, a.from, a.to);
          }
        }
      }
      if (options) {
        // {{date user.created_at}}: only date=… is read
        for (const p of tagPositionalArguments(tag)) {
          if (cursor >= p.from && cursor <= p.to) continue;
          const effect = isDateHelper ? " and the current date is used" : "";
          const value = text.slice(p.from, p.to); // the real text, not the hidden ( … )
          const hint = options.includes("date") ? ` To use a date from a variable, write date=${value}.` : "";
          add("error", `${name} only reads named options, so ${value} is ignored${effect}.${hint}`, p.from, p.to);
        }
      }
      if (isDateHelper) {
        const hasFormat = takesFormat(config, name);
        for (const arg of tagArguments(tag)) {
          // Formats are checked while typing; a time zone waits until you're done (its picker is open meanwhile)
          if (arg.name === "format" && hasFormat && !arg.value.trim()) {
            add("error", `The format is empty, so ${defaultFormat} is used. Click to pick one.`, arg.valueFrom - 1, arg.valueTo + 1);
            continue;
          }
          if (!arg.value || (arg.name === "timezone" && cursor >= arg.valueFrom && cursor <= arg.valueTo)) continue;
          if (arg.name === "timezone" && !isKnownTimezone(arg.value)) {
            add("error", `Unknown time zone "${arg.value}", so the default time zone is used. Click it to pick one from the list.`, arg.valueFrom, arg.valueTo);
          }
          if (arg.name === "format" && hasFormat) {
            const problems = formatProblems(arg.value);
            if (problems.length) {
              const tz = tagArguments(tag).find((a) => a.name === "timezone")?.value;
              const preview = formatMomentPreview(arg.value, now, tz && isKnownTimezone(tz) ? tz : undefined);
              // The format works; these point out output that is probably not what was meant
              add("warning", `This prints "${preview}". ${problems.join(" ")} Click to pick a ready format.`, arg.valueFrom, arg.valueTo);
            }
          }
        }
      }
    }
  }

  for (const open of stack) {
    issues.push({ from: open.tag.from, to: open.tag.to, severity: "error", message: `${missingClose(open)} ${BREAKS_ALL}` });
  }

  // Hovering shows one message per spot, so when two land on the same text keep the most serious
  const rank = (i: TemplateIssue) => (i.severity === "error" ? 1 : 0) + (i.message.includes(BREAKS_ALL) ? 1 : 0);
  const best = new Map<string, TemplateIssue>();
  for (const issue of issues) {
    const key = `${issue.from}:${issue.to}`;
    const current = best.get(key);
    if (!current || rank(issue) > rank(current)) best.set(key, issue);
  }
  return Array.from(best.values());
}

const errorMark = (message: string) => Decoration.mark({ class: "cm-template-error", attributes: { title: message } });
const warningMark = (message: string) => Decoration.mark({ class: "cm-template-warning", attributes: { title: message } });
const PICKER_TITLES: Record<string, string> = {
  timezone: "Click to pick a time zone",
  format: "Click to pick a date format",
  variable: "Click to change the variable",
  object: "Prints this group as JSON. Click to pick another",
};
const pickerMark = (kind: string, title = PICKER_TITLES[kind]) => Decoration.mark({ class: "cm-picker-value", attributes: { title } });

function buildDecorations(state: EditorState): { issues: TemplateIssue[]; decorations: DecorationSet } {
  const config = state.facet(templateConfigFacet);
  const text = state.doc.toString();
  const ranges = [];

  // Make the variables, the timezone='…' / format='…' values of date helpers and the groups of object helpers look clickable
  for (const tag of scanTags(text)) {
    if (!tag.closed) continue;
    for (const v of tagVariables(tag)) {
      if (hasKnownRoot(v.value, config.variableRoots)) ranges.push(pickerMark("variable").range(v.from, v.to));
    }
    // The tag itself and each ( … ) inside it, like {{#eq (day timezone='…') 'Sunday'}}
    for (const call of tagCalls(tag)) {
      const helper = tagHelperName(call.content);
      if (config.objectHelpers.includes(helper)) {
        const arg = objectArgument(call);
        if (arg && arg.value) ranges.push(pickerMark("object").range(arg.valueFrom, arg.valueTo));
        continue;
      }
      if (!config.dateHelpers.includes(helper)) continue;
      // Only this call's own values (not those of a ( … ) nested inside it)
      const args = tagArguments(call).filter((a) => innermostCall(call, a.valueFrom) === call);
      const tz = args.find((a) => a.name === "timezone")?.value;
      for (const arg of args) {
        if (arg.valueTo <= arg.valueFrom) continue;
        if (arg.name === "timezone") ranges.push(pickerMark("timezone").range(arg.valueFrom, arg.valueTo));
        if (arg.name === "format" && takesFormat(config, helper)) {
          // Hover shows what the format prints right now
          const preview = formatMomentPreview(arg.value, new Date(), tz && isKnownTimezone(tz) ? tz : undefined);
          ranges.push(pickerMark("format", `Prints "${preview}". Click to pick a date format`).range(arg.valueFrom, arg.valueTo));
        }
      }
    }
  }

  const issues = config.validate ? findTemplateIssues(text, config, state.selection.main.head) : [];
  for (const issue of issues) {
    ranges.push((issue.severity === "error" ? errorMark : warningMark)(issue.message).range(issue.from, issue.to));
  }
  return { issues, decorations: Decoration.set(ranges, true) };
}

const lineHasTag = (state: EditorState, pos: number) => state.doc.lineAt(pos).text.includes("{{");

/** Holds the current problems and their underlines */
export const templateIssuesField = StateField.define<{ issues: TemplateIssue[]; decorations: DecorationSet }>({
  create: (state) => buildDecorations(state),
  update(value, tr) {
    if (tr.docChanged || tr.reconfigured) return buildDecorations(tr.state);
    // The cursor only matters inside a tag (the tag being typed isn't flagged): skip moves between lines without one
    if (tr.selection && (lineHasTag(tr.startState, tr.startState.selection.main.head) || lineHasTag(tr.state, tr.state.selection.main.head))) return buildDecorations(tr.state);
    return value;
  },
  // Drawn inside the {{ }} highlight, so the highlight stays one piece instead of being split around them
  provide: (field) => Prec.highest(EditorView.decorations.from(field, (v) => v.decorations)),
});

export function getTemplateIssues(state: EditorState): TemplateIssue[] {
  return state.field(templateIssuesField, false)?.issues || [];
}
