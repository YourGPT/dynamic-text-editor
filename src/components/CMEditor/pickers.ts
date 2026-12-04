// Data and helpers for the pickers shown inside tags: the time zone and date format of date helpers,
// and the variable group of object helpers. Formats use moment.js tokens.

const FALLBACK_TIMEZONES = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Toronto",
  "America/Sao_Paulo",
  "America/Mexico_City",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Madrid",
  "Europe/Moscow",
  "Africa/Cairo",
  "Africa/Johannesburg",
  "Africa/Lagos",
  "Asia/Dubai",
  "Asia/Karachi",
  "Asia/Calcutta",
  "Asia/Kolkata",
  "Asia/Dhaka",
  "Asia/Bangkok",
  "Asia/Singapore",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Australia/Sydney",
  "Australia/Melbourne",
  "Pacific/Auckland",
];

let timezoneCache: string[] | null = null;

/** All IANA time zones the browser knows (plus UTC), or a short fallback list on old browsers. */
export function getTimezones(): string[] {
  if (timezoneCache) return timezoneCache;
  let zones: string[] = [];
  try {
    const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    zones = supported ? supported("timeZone") : [];
  } catch {
    zones = [];
  }
  if (zones.length === 0) zones = FALLBACK_TIMEZONES;
  // moment-timezone knows both the old and new names for India; the browser lists only one
  const extra = ["UTC", "Asia/Kolkata", "Asia/Calcutta"].filter((z) => !zones.includes(z));
  timezoneCache = [...extra, ...zones];
  return timezoneCache;
}

/** Common names people search for that aren't part of the zone id */
const TIMEZONE_ALIASES: Record<string, string[]> = {
  "Asia/Calcutta": ["india", "ist", "mumbai", "delhi", "bangalore", "chennai"],
  "Asia/Kolkata": ["india", "ist", "mumbai", "delhi", "bangalore", "chennai"],
  "America/New_York": ["est", "edt", "eastern", "usa", "us east", "new york"],
  "America/Chicago": ["cst", "cdt", "central"],
  "America/Denver": ["mst", "mdt", "mountain"],
  "America/Los_Angeles": ["pst", "pdt", "pacific", "california", "san francisco"],
  "Europe/London": ["uk", "gmt", "bst", "britain", "england"],
  "Europe/Paris": ["cet", "france"],
  "Europe/Berlin": ["cet", "germany"],
  "Asia/Dubai": ["uae", "gst", "abu dhabi"],
  "Asia/Singapore": ["sgt"],
  "Asia/Tokyo": ["jst", "japan"],
  "Asia/Shanghai": ["china", "beijing"],
  "Australia/Sydney": ["aest", "australia"],
  UTC: ["gmt", "utc", "universal", "zulu"],
};

/** Lower-case text to search a zone by: "America/New_York" -> "america new york" plus its aliases */
export function timezoneSearchText(zone: string): string {
  return `${zone.toLowerCase().replace(/[/_]/g, " ")} ${(TIMEZONE_ALIASES[zone] || []).join(" ")}`;
}

// Zone names without a "/" that moment-timezone also knows
const SHORT_ZONE_NAMES = ["UTC", "GMT", "EST", "MST", "HST", "EST5EDT", "CST6CDT", "MST7MDT", "PST8PDT"];

/**
 * A zone moment-timezone can use: one from the list, or another real IANA name such as US/Eastern.
 * Browsers also accept loose names like "ist", which moment-timezone doesn't, so those don't count.
 */
export function isKnownTimezone(zone: string): boolean {
  if (getTimezones().includes(zone) || SHORT_ZONE_NAMES.includes(zone)) return true;
  if (!zone.includes("/")) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** "UTC+05:30 · 4:30 PM" for a zone, at the given moment */
export function timezoneDetail(zone: string, now: Date): string {
  try {
    const time = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(now);
    const offsetPart = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortOffset" })
      .formatToParts(now)
      .find((p) => p.type === "timeZoneName")?.value;
    const offset = offsetPart ? offsetPart.replace("GMT", "UTC") : "";
    return offset ? `${offset === "UTC" ? "UTC±0" : offset} · ${time}` : time;
  } catch {
    return "";
  }
}

export interface FormatPreset {
  format: string;
  name: string;
}

export const DATE_FORMAT_PRESETS: FormatPreset[] = [
  { format: "dddd, MMMM Do YYYY, h:mm:ss a", name: "Full date and time" },
  { format: "MMMM Do YYYY", name: "Long date" },
  { format: "MMM D, YYYY", name: "Medium date" },
  { format: "D MMM YYYY, h:mm A", name: "Date and time" },
  { format: "DD/MM/YYYY", name: "Day/month/year" },
  { format: "MM/DD/YYYY", name: "Month/day/year (US)" },
  { format: "YYYY-MM-DD", name: "ISO date" },
  { format: "YYYY-MM-DD HH:mm:ss", name: "ISO date and time" },
  { format: "dddd", name: "Weekday" },
  { format: "h:mm a", name: "Time (12-hour)" },
  { format: "HH:mm", name: "Time (24-hour)" },
  { format: "Do MMMM", name: "Day and month" },
];

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Date parts of a moment in a time zone (falls back to the browser's zone if it's not valid) */
function partsInZone(now: Date, zone?: string) {
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone || undefined,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hourCycle: "h23",
      weekday: "short",
    });
  } catch {
    fmt = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23", weekday: "short" });
  }
  const get = (type: string) => fmt.formatToParts(now).find((p) => p.type === type)?.value || "";
  const shortDay = get("weekday");
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")) % 24,
    minute: Number(get("minute")),
    second: Number(get("second")),
    weekday: Math.max(0, WEEKDAYS.findIndex((d) => d.startsWith(shortDay))),
  };
}

/** Preview a moment.js format string (the common tokens) for "now" in the given zone */
export function formatMomentPreview(format: string, now: Date, zone?: string): string {
  const p = partsInZone(now, zone);
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  const tokens: Record<string, string> = {
    YYYY: String(p.year),
    YY: String(p.year).slice(-2),
    MMMM: MONTHS[p.month - 1],
    MMM: MONTHS[p.month - 1].slice(0, 3),
    MM: pad(p.month),
    M: String(p.month),
    Do: ordinal(p.day),
    DD: pad(p.day),
    D: String(p.day),
    dddd: WEEKDAYS[p.weekday],
    ddd: WEEKDAYS[p.weekday].slice(0, 3),
    dd: WEEKDAYS[p.weekday].slice(0, 2),
    HH: pad(p.hour),
    H: String(p.hour),
    hh: pad(h12),
    h: String(h12),
    mm: pad(p.minute),
    m: String(p.minute),
    ss: pad(p.second),
    s: String(p.second),
    A: p.hour < 12 ? "AM" : "PM",
    a: p.hour < 12 ? "am" : "pm",
  };
  return format.replace(/\[([^\]]*)]|YYYY|YY|MMMM|MMM|MM|M|Do|DD|D|dddd|ddd|dd|HH|H|hh|h|mm|m|ss|s|A|a/g, (match, literal) =>
    literal !== undefined ? literal : (tokens[match] ?? match)
  );
}

export interface ObjectGroup {
  name: string;
  description: string;
}

export interface SubexpressionHelper {
  name: string;
  /** What to insert inside an empty ( ), e.g. "eq user.country 'India'" */
  snippet: string;
  description: string;
}
