// Small, dependency-free parser for the {{ }} tags in the editor text. Shared by the
// pickers (to find the timezone='…' / format='…' value under the cursor) and the validator.

export interface TemplateTag {
  /** Position of the opening {{ (or {{{) */
  from: number;
  /** Position just after the closing }} (or }}}), or where the unclosed tag stops */
  to: number;
  /** Start / end of the text between the braces */
  contentFrom: number;
  contentTo: number;
  /** {{{ … }}} (unescaped output) */
  triple: boolean;
  /** false when the closing braces are missing */
  closed: boolean;
  content: string;
}

/** Find every {{ … }} / {{{ … }}} tag in the text, including unclosed ones. */
export function scanTags(text: string): TemplateTag[] {
  const tags: TemplateTag[] = [];
  let i = text.indexOf("{{");
  while (i !== -1) {
    // {{!-- … --}} comments may hold other tags (a commented-out {{x}}): they run to the first --}}
    const longComment = text.slice(i).match(/^\{\{~?!--/);
    if (longComment) {
      const end = text.slice(i + longComment[0].length).search(/--~?\}\}/);
      if (end !== -1) {
        const close = i + longComment[0].length + end;
        const closeLen = text.startsWith("--~", close) ? 5 : 4;
        tags.push({ from: i, to: close + closeLen, contentFrom: i + 2, contentTo: close + closeLen - 2, triple: false, closed: true, content: text.slice(i + 2, close + closeLen - 2) });
        i = text.indexOf("{{", close + closeLen);
        continue;
      }
    }
    const triple = text[i + 2] === "{";
    const openLen = triple ? 3 : 2;
    const closeStr = triple ? "}}}" : "}}";
    const nextOpen = text.indexOf("{{", i + openLen);
    const close = text.indexOf(closeStr, i + openLen);

    if (close === -1 || (nextOpen !== -1 && nextOpen < close)) {
      // Unclosed: it runs to the end of the line (or the next tag, if that comes first)
      const lineEnd = text.indexOf("\n", i);
      const stops = [lineEnd, nextOpen, text.length].filter((n) => n !== -1);
      const end = Math.min(...stops);
      tags.push({ from: i, to: end, contentFrom: i + openLen, contentTo: end, triple, closed: false, content: text.slice(i + openLen, end) });
      i = nextOpen;
      continue;
    }

    tags.push({ from: i, to: close + closeStr.length, contentFrom: i + openLen, contentTo: close, triple, closed: true, content: text.slice(i + openLen, close) });
    i = text.indexOf("{{", close + closeStr.length);
  }
  return tags;
}

/** First word of a tag, without a leading #, / or ^ (e.g. "#eq a b" -> "eq"; Handlebars allows "# eq a b" too). */
export function tagHelperName(content: string): string {
  return content.trim().replace(/^[#/^]\s*/, "").split(/[\s(]/)[0] || "";
}

export interface TagArgument {
  name: string;
  /** Absolute positions of the value between the quotes */
  valueFrom: number;
  valueTo: number;
  value: string;
  quoteClosed: boolean;
}

/** Named arguments like format='…' timezone="…" inside a tag, with absolute positions. */
export function tagArguments(tag: TemplateTag): TagArgument[] {
  const args: TagArgument[] = [];
  const re = /([A-Za-z_]\w*)\s*=\s*(['"])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag.content)) !== null) {
    const quote = m[2];
    const valueStart = m.index + m[0].length;
    const closeIdx = tag.content.indexOf(quote, valueStart);
    const valueEnd = closeIdx === -1 ? tag.content.length : closeIdx;
    args.push({
      name: m[1],
      valueFrom: tag.contentFrom + valueStart,
      valueTo: tag.contentFrom + valueEnd,
      value: tag.content.slice(valueStart, valueEnd),
      quoteClosed: closeIdx !== -1,
    });
    re.lastIndex = closeIdx === -1 ? tag.content.length : closeIdx + 1;
  }
  return args;
}

/** The tag text with quoted strings blanked out (same length), so checks don't look inside text */
export function blankStrings(content: string): string {
  return content.replace(/(['"])(?:(?!\1).)*\1?/g, (m) => " ".repeat(m.length));
}

export interface NamedArgument {
  name: string;
  /** Absolute positions of the whole name=value */
  from: number;
  to: number;
  /** The value as written: 'dddd' (quotes kept), CONTACT.created_at, (sub …), or "" when missing */
  raw: string;
}

/** Every name=value in a tag, whether the value is quoted, a variable or a (sub expression) */
export function tagNamedArguments(tag: TemplateTag): NamedArgument[] {
  const code = blankStrings(tag.content);
  const args: NamedArgument[] = [];
  // Find "name=" in the blanked text, but skip spaces and read the value in the real text:
  // in the blanked text a quoted value is all spaces and would be swallowed as whitespace
  const re = /([A-Za-z_]\w*)\s*=/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    let valueStart = m.index + m[0].length;
    valueStart += (tag.content.slice(valueStart).match(/^\s*/) || [""])[0].length;
    const value = tag.content.slice(valueStart).match(/^('(?:[^'\\]|\\.)*'?|"(?:[^"\\]|\\.)*"?|\([^)]*\)?|[^\s)]+)/);
    const end = valueStart + (value ? value[0].length : 0);
    args.push({ name: m[1], from: tag.contentFrom + m.index, to: tag.contentFrom + end, raw: value ? value[0] : "" });
    re.lastIndex = Math.max(end, re.lastIndex);
  }
  return args;
}

export interface VariableToken {
  /** Absolute positions of the variable, e.g. CONTACT.country */
  from: number;
  to: number;
  value: string;
}

/** Variable paths like CONTACT.country inside a tag (text in quotes is skipped) */
export function tagVariables(tag: TemplateTag): VariableToken[] {
  const code = blankStrings(tag.content);
  const tokens: VariableToken[] = [];
  const re = /[A-Za-z_]\w*\.[\w.]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const from = tag.contentFrom + m.index;
    tokens.push({ from, to: from + m[0].length, value: m[0] });
  }
  return tokens;
}

/** Values given without a name after the helper, like CONTACT.created_at in {{date CONTACT.created_at}} */
export function tagPositionalArguments(tag: TemplateTag): VariableToken[] {
  const chars = tag.content.split("");
  for (const a of tagNamedArguments(tag)) {
    for (let i = a.from - tag.contentFrom; i < a.to - tag.contentFrom; i++) chars[i] = " ";
  }
  const rest = chars.join("");
  const head = rest.match(/^\s*~?\s*[#^]?\s*[A-Za-z_]\w*/); // the helper name itself
  const tokens: VariableToken[] = [];
  const re = /'(?:[^'\\]|\\.)*'?|"(?:[^"\\]|\\.)*"?|\([^)]*\)?|[^\s()~]+/g;
  re.lastIndex = head ? head[0].length : 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest)) !== null) {
    const from = tag.contentFrom + m.index;
    tokens.push({ from, to: from + m[0].length, value: m[0] });
  }
  return tokens;
}

/** True when the variable starts with a known group (CONTACT, FLOW…), in any letter case */
export function hasKnownRoot(value: string, roots: string[]): boolean {
  const root = value.split(".")[0].toLowerCase();
  return roots.some((r) => r.toLowerCase() === root);
}

/** Which helpers get the pickers (the part of the editor's template rules that findPickerTarget needs) */
export interface PickerRules {
  /** Helpers whose timezone='…' / format='…' values get the time zone and date format pickers */
  dateHelpers: string[];
  /** Helpers whose value is a whole variable group, picked from a list */
  objectHelpers: string[];
  /** The name='value' options each helper reads, when known */
  namedOptionHelpers: Record<string, string[]>;
}

/** A record's own value for a helper name, so names like "constructor" or "toString" don't hit Object.prototype */
export function ownValue<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** True when a date helper reads format='…' (assumed when its options aren't listed) */
export function takesFormat(rules: PickerRules, helper: string): boolean {
  const options = ownValue(rules.namedOptionHelpers, helper);
  return !options || options.includes("format");
}

/**
 * The calls in a tag: the tag itself, then each ( … ) subexpression inside it as its own tag-like call
 * (positions are absolute, content is the text between the brackets). An unclosed ( runs to the end.
 */
export function tagCalls(tag: TemplateTag): TemplateTag[] {
  const calls: TemplateTag[] = [tag];
  const code = blankStrings(tag.content);
  const sub = (open: number, close: number, closed: boolean): TemplateTag => ({
    from: tag.contentFrom + open,
    to: tag.contentFrom + close + (closed ? 1 : 0),
    contentFrom: tag.contentFrom + open + 1,
    contentTo: tag.contentFrom + close,
    triple: tag.triple,
    closed: tag.closed && closed,
    content: tag.content.slice(open + 1, close),
  });
  const stack: number[] = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "(") stack.push(i);
    else if (code[i] === ")" && stack.length) calls.push(sub(stack.pop()!, i, true));
  }
  for (const open of stack) calls.push(sub(open, code.length, false));
  return calls;
}

/**
 * A call with the ( … ) calls nested directly inside it filled with "_", so reading its arguments finds only
 * its own: in {{#eq (day timezone='…') 'Sunday'}} the eq call doesn't see day's timezone=. Same positions.
 */
export function ownArguments(call: TemplateTag, calls: TemplateTag[]): TemplateTag {
  const inside = (o: TemplateTag, c: TemplateTag) => o.from <= c.from && o.to >= c.to && (o.from < c.from || o.to > c.to);
  const nested = calls.filter((c) => c !== call && c.from >= call.contentFrom && c.to <= call.contentTo);
  const chars = call.content.split("");
  for (const c of nested) {
    if (nested.some((o) => o !== c && inside(o, c))) continue; // inside another nested call: hidden with it
    for (let i = c.from + 1; i < c.to - (c.closed ? 1 : 0); i++) chars[i - call.contentFrom] = "_";
  }
  return { ...call, content: chars.join("") };
}

/** The smallest call (tag or ( … ) inside it) whose content holds pos */
export function innermostCall(tag: TemplateTag, pos: number): TemplateTag {
  let best = tag;
  for (const call of tagCalls(tag)) {
    if (pos >= call.contentFrom && pos <= call.contentTo && call.contentTo - call.contentFrom < best.contentTo - best.contentFrom) best = call;
  }
  return best;
}

/** The ( … ) subexpression the cursor is directly in (not the tag itself), if any */
export function findSubexpressionAt(lineText: string, lineFrom: number, pos: number): TemplateTag | null {
  for (const t of scanTags(lineText)) {
    const tag = { ...t, from: t.from + lineFrom, to: t.to + lineFrom, contentFrom: t.contentFrom + lineFrom, contentTo: t.contentTo + lineFrom };
    if (pos < tag.contentFrom || pos > tag.contentTo) continue;
    const call = innermostCall(tag, pos);
    return call === tag ? null : call;
  }
  return null;
}

/** The value after an object helper, like CONTACT in {{{json CONTACT}}}, when the cursor is on it */
export function objectArgument(tag: TemplateTag): { valueFrom: number; valueTo: number; value: string } | null {
  const head = tag.content.match(/^\s*~?\s*[A-Za-z_]\w*(\s+)/); // the helper name and the space after it
  if (!head) return null;
  const valueFrom = tag.contentFrom + head[0].length;
  const value = (tag.content.slice(head[0].length).match(/^[^\s)~}]*/) || [""])[0];
  return { valueFrom, valueTo: valueFrom + value.length, value };
}

function objectArgumentTarget(tag: TemplateTag, helper: string, pos: number): PickerTarget | null {
  const arg = objectArgument(tag);
  return arg && pos >= arg.valueFrom && pos <= arg.valueTo ? { kind: "object", helper, ...arg } : null;
}

export interface PickerTarget {
  kind: "timezone" | "format" | "object";
  helper: string;
  valueFrom: number;
  valueTo: number;
  value: string;
  /** timezone='…' from the same tag, used for the format preview */
  timezone?: string;
}

/**
 * If the cursor is inside the timezone='…' or format='…' value of a date helper, or the group after an
 * object helper, return that value's position. Only looks at the cursor's line, since tags don't span lines.
 */
export function findPickerTarget(lineText: string, lineFrom: number, pos: number, rules: PickerRules): PickerTarget | null {
  const tags = scanTags(lineText);
  for (const t of tags) {
    const whole = { ...t, from: t.from + lineFrom, to: t.to + lineFrom, contentFrom: t.contentFrom + lineFrom, contentTo: t.contentTo + lineFrom };
    if (pos < whole.contentFrom || pos > whole.contentTo) continue;
    // The innermost call around the cursor: the tag itself, or a ( … ) inside it like (day timezone='…')
    const tag = innermostCall(whole, pos);
    const helper = tagHelperName(tag.content);
    if (rules.objectHelpers.includes(helper)) return objectArgumentTarget(tag, helper, pos);
    if (!rules.dateHelpers.includes(helper)) return null;
    const args = tagArguments(tag);
    const tz = args.find((a) => a.name === "timezone")?.value;
    for (const a of args) {
      // A helper without a format option (one that always prints the weekday, say) gets no format picker
      const pickable = a.name === "timezone" || (a.name === "format" && takesFormat(rules, helper));
      if (pickable && pos >= a.valueFrom && pos <= a.valueTo) {
        return { kind: a.name as PickerTarget["kind"], helper, valueFrom: a.valueFrom, valueTo: a.valueTo, value: a.value, timezone: tz };
      }
    }
    return null;
  }
  return null;
}
