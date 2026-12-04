// Checks the {{ }} tags while the user types and underlines the broken ones.
// A single broken tag (for example a {{#if}} without {{/if}}) makes the backend skip
// processing the whole text, so these are worth catching in the editor.

import { EditorState, Facet, Prec, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { blankStrings, DATE_HELPERS, hasKnownRoot, innermostCall, OBJECT_HELPERS, objectArgument, scanTags, tagArguments, tagCalls, tagHelperName, tagNamedArguments, tagPositionalArguments, tagVariables, TemplateTag } from "./templateTags";
import { formatMomentPreview, isKnownTimezone } from "./pickers";

export interface TemplateIssue {
  from: number;
  to: number;
  severity: "error" | "warning";
  message: string;
}

export interface TemplateConfig {
  /** Turn the underlines off */
  validate: boolean;
  /** Variable roots from the suggestions, e.g. CONTACT, FLOW (used for the case check) */
  variableRoots: string[];
  /** Helpers that take positional values, with an example of correct use */
  positionalHelpers: Record<string, string>;
  /** Every variable in the suggestions, e.g. CONTACT.email (to catch typos) */
  knownVariables: string[];
  /** Groups whose fields aren't all listed (FLOW holds the flow's own variables), so any field is allowed */
  openRoots: string[];
  /** Helper names the backend understands */
  knownHelpers: string[];
}

// Helpers built into Handlebars, and the ones the YourGPT backend registers (helper/handlebarsFunction.js)
const BUILTIN_HELPERS = ["if", "unless", "each", "with", "lookup", "log"];
const BACKEND_HELPERS = ["and", "concat", "date", "day", "eq", "gt", "includes", "isset", "jsonStringify", "lowercase", "lt", "not", "or", "safeHTML", "trim", "uppercase"];
// Helpers that read name='value' options (helper/handlebarsFunction.js reads options.hash), never plain values only
const NAMED_OPTION_HELPERS = ["date", "day"];
// Variable groups whose fields come from the user's own data, so we can't list them all
const DEFAULT_OPEN_ROOTS = ["FLOW", "TOOL_PARAMS", "SESSION_DATA", "CONTACT_DATA", "VISITOR_DATA"];

const DEFAULT_CONFIG: TemplateConfig = {
  validate: true,
  variableRoots: [],
  positionalHelpers: {},
  knownVariables: [],
  openRoots: DEFAULT_OPEN_ROOTS,
  knownHelpers: [...BUILTIN_HELPERS, ...BACKEND_HELPERS],
};

export const templateConfigFacet = Facet.define<TemplateConfig, TemplateConfig>({
  combine: (values) => (values.length ? values[values.length - 1] : DEFAULT_CONFIG),
});

/** Build the validator's knowledge from the editor suggestions */
export function buildTemplateConfig(suggestions: Array<{ value: string; type?: string }>, validate: boolean): TemplateConfig {
  const roots = new Set<string>();
  const positionalHelpers: Record<string, string> = {};
  const knownVariables: string[] = [];
  const openRoots = new Set(DEFAULT_OPEN_ROOTS);
  const knownHelpers = new Set([...BUILTIN_HELPERS, ...BACKEND_HELPERS]);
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
      const inner = value.replace(/^\{/, "").replace(/\}$/, ""); // "{jsonStringify CONTACT}" (triple-brace snippet)
      const name = tagHelperName(inner);
      if (name) knownHelpers.add(name);
      if (/\w\s*=\s*['"]/.test(value)) continue; // helpers that really take name='…' (date, day)
      if (!name || NAMED_OPTION_HELPERS.includes(name)) continue;
      positionalHelpers[name] = value.includes("}}") || inner !== value ? "" : `{{${value}}}`;
      // Helpers used inside #if, like (and a b), take plain values too
      const subRe = /\(([A-Za-z_]\w*)\s/g;
      let sub: RegExpExecArray | null;
      while ((sub = subRe.exec(inner)) !== null) {
        if (!(sub[1] in positionalHelpers) && !NAMED_OPTION_HELPERS.includes(sub[1])) positionalHelpers[sub[1]] = "";
      }
    }
  }
  return { validate, variableRoots: Array.from(roots), positionalHelpers, knownVariables, openRoots: Array.from(openRoots), knownHelpers: Array.from(knownHelpers) };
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

/**
 * A tag's own arguments: quoted text and ( … ) sub-expressions blanked out, so
 * {{#eq (day timezone='Asia/Kolkata') 'Sunday'}} doesn't count day's timezone= as eq's
 */
function outerArguments(code: string): string {
  let out = "";
  let depth = 0;
  let quote: string | null = null;
  for (const ch of code) {
    if (quote) {
      if (ch === quote) quote = null;
      out += " ";
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += " ";
    } else if (ch === "(") {
      depth++;
      out += " ";
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      out += " ";
    } else out += depth ? " " : ch;
  }
  return out;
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

// Said on mistakes that make the backend give up on the whole text: Handlebars can't read it, so
// compileTemplate sends the text as it is, with every {{ }} unfilled
const BREAKS_ALL = "Until this is fixed, none of the {{ }} tags in this text will work.";
// An unknown helper only fails when its tag runs (a tag inside an {{else}} may not run every time)
const BREAKS_WHEN_RUN = "When this tag runs, none of the {{ }} tags in this text will work.";

// Options the backend's date helpers read (helper/handlebarsFunction.js); anything else is ignored
const DATE_HELPER_OPTIONS: Record<string, string[]> = {
  date: ["format", "timezone", "date"],
  day: ["timezone", "date"],
};

/** `now` is the time used for format previews in messages: pass the same one to compare two checks */
export function findTemplateIssues(text: string, config: TemplateConfig, cursor: number, now: Date = new Date()): TemplateIssue[] {
  const issues: TemplateIssue[] = [];
  const stack: Array<{ name: string; tag: TemplateTag; sawElse: boolean }> = [];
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
    if (trimmed.startsWith("#")) {
      if (!name) breaksAll("A block needs a helper name, like {{#if …}}.");
      else stack.push({ name, tag, sawElse: false });
    } else if (trimmed.startsWith("/")) {
      const openIdx = stack.map((s) => s.name).lastIndexOf(name);
      if (openIdx !== -1) {
        // Anything opened after the matching block was never closed
        for (const open of stack.splice(openIdx + 1)) breaksAll(`Missing {{/${open.name}}} to close this block.`, open.tag.from, open.tag.to);
        stack.pop();
      } else if (stack.length) {
        // Opened and closed with different names, e.g. {{#e …}} … {{/eq}}: one of the two is a typo
        const open = stack.pop()!;
        const fix =
          isKnownHelper(name) && !isKnownHelper(open.name)
            ? `Change {{#${open.name}}} to {{#${name}}}.`
            : isKnownHelper(open.name) && !isKnownHelper(name)
              ? `Change {{/${name}}} to {{/${open.name}}}.`
              : "Use the same name in both.";
        const message = `This block opens with {{#${open.name}}} but closes with {{/${name}}}. ${fix}`;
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

    // Unknown helpers ({{uppercse …}}, {{#e …}}, (adn …), {{else iff …}}): the backend can't run the text at all
    if (!trimmed.startsWith("/")) {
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

    // name='value' arguments on a helper that only reads plain values in order
    const helperExample = config.positionalHelpers[name];
    if (helperExample !== undefined && /[A-Za-z_]\w*\s*=/.test(outerArguments(code))) {
      add("error", `${name} doesn't read name='value' arguments, so it gets nothing.${helperExample ? ` Use plain values in order, like ${helperExample}` : " Pick it again from the {{ list to get the right form."}`);
    }

    // {{date}} / {{day}}: misspelled or unquoted options are silently ignored
    if (DATE_HELPERS.includes(name)) {
      const options = DATE_HELPER_OPTIONS[name] || [];
      for (const a of tagNamedArguments(tag)) {
        if (cursor >= a.from && cursor <= a.to) continue; // being typed
        if (!options.includes(a.name)) {
          if (name === "day" && a.name === "format") {
            add("error", "day always prints the weekday name (like Tuesday), so format is ignored. Use {{date format='…'}} for other formats.", a.from, a.to);
            continue;
          }
          const guess = closestMatch(a.name, options);
          const effect =
            guess === "format" ? " and the default format (2026-12-01 13:45:00) is used" : guess === "timezone" ? " and the server's time zone is used" : guess === "date" ? " and today's date is used" : "";
          add("error", `${name} has no "${a.name}" option, so it's ignored${effect}.${guess ? ` Did you mean ${guess}?` : ` It reads ${options.join(", ")}.`}`, a.from, a.to);
          continue;
        }
        if (!a.raw) {
          add("error", `${a.name}= has no value. Add one in quotes, or remove it.`, a.from, a.to);
        } else if ((a.name === "format" || a.name === "timezone") && !/^['"(]/.test(a.raw) && !a.raw.includes(".")) {
          // format=dddd is read as a variable called "dddd", which is empty
          const fallback = a.name === "format" ? "default format" : "server's time zone";
          add("error", `${a.raw} needs quotes. Without them it's read as a variable name, comes out empty, and the ${fallback} is used. Write ${a.name}='${a.raw}'.`, a.from, a.to);
        }
      }
      // {{date CONTACT.created_at}}: the backend only reads date=…
      for (const p of tagPositionalArguments(tag)) {
        if (cursor >= p.from && cursor <= p.to) continue;
        add("error", `${name} only reads named options, so ${p.value} is ignored and it shows ${name === "day" ? "today's weekday" : "the current date and time"}. To use a date from a variable, write date=${p.value}.`, p.from, p.to);
      }

      for (const arg of tagArguments(tag)) {
        // Formats are checked while typing; a time zone waits until you're done (its picker is open meanwhile)
        if (arg.name === "format" && name === "date" && !arg.value.trim()) {
          add("error", "The format is empty, so the default format (2026-12-01 13:45:00) is used. Click to pick one.", arg.valueFrom - 1, arg.valueTo + 1);
          continue;
        }
        if (!arg.value || (arg.name === "timezone" && cursor >= arg.valueFrom && cursor <= arg.valueTo)) continue;
        if (arg.name === "timezone" && !isKnownTimezone(arg.value)) {
          add("error", `Unknown time zone "${arg.value}", so the server's time zone is used. Click it to pick one from the list.`, arg.valueFrom, arg.valueTo);
        }
        if (arg.name === "format" && name === "date") {
          const problems = formatProblems(arg.value);
          if (problems.length) {
            const tz = tagArguments(tag).find((a) => a.name === "timezone")?.value;
            const preview = formatMomentPreview(arg.value, now, tz && isKnownTimezone(tz) ? tz : undefined);
            add("error", `This prints "${preview}". ${problems.join(" ")} Click to pick a ready format.`, arg.valueFrom, arg.valueTo);
          }
        }
      }
    }
  }

  for (const open of stack) {
    issues.push({ from: open.tag.from, to: open.tag.to, severity: "error", message: `Missing {{/${open.name}}} to close this block. ${BREAKS_ALL}` });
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

  // Make the variables, and the timezone='…' / format='…' values of {{date}} / {{day}}, look clickable
  for (const tag of scanTags(text)) {
    if (!tag.closed) continue;
    for (const v of tagVariables(tag)) {
      if (hasKnownRoot(v.value, config.variableRoots)) ranges.push(pickerMark("variable").range(v.from, v.to));
    }
    // The tag itself and each ( … ) inside it, like {{#eq (day timezone='…') 'Sunday'}}
    for (const call of tagCalls(tag)) {
      const helper = tagHelperName(call.content);
      if (OBJECT_HELPERS.includes(helper)) {
        const arg = objectArgument(call);
        if (arg && arg.value) ranges.push(pickerMark("object").range(arg.valueFrom, arg.valueTo));
        continue;
      }
      if (!DATE_HELPERS.includes(helper)) continue;
      // Only this call's own values (not those of a ( … ) nested inside it)
      const args = tagArguments(call).filter((a) => innermostCall(call, a.valueFrom) === call);
      const tz = args.find((a) => a.name === "timezone")?.value;
      for (const arg of args) {
        if (arg.valueTo <= arg.valueFrom) continue;
        if (arg.name === "timezone") ranges.push(pickerMark("timezone").range(arg.valueFrom, arg.valueTo));
        if (arg.name === "format" && helper === "date") {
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
