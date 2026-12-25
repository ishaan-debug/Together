// Shared by apps/signaling and apps/web. Node runs this file as-is (type stripping), so it holds
// all runtime code; other files may only contribute types, which are erased.

export type * from "./events.js";
export type * from "./auth.js";
export type * from "./meetings.js";

import type { SignupRequest } from "./auth.js";
import type { Recurrence, Schedule } from "./meetings.js";
import type { MediaKind, MediaSource, MediaState, MediasoupObject, Role } from "./events.js";

/** A meeting code such as "abc-defg-hij": 10 lowercase letters, about 47 bits of randomness. */
export type RoomId = string;

const ROOM_ID_PATTERN = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
const LETTERS = "abcdefghijklmnopqrstuvwxyz";

export function isRoomId(value: unknown): value is RoomId {
  return typeof value === "string" && ROOM_ID_PATTERN.test(value);
}

/** A new random meeting code. Uses Web Crypto, available in browsers and Node 20+. */
export function generateRoomId(): RoomId {
  // 256 is not a multiple of 26, so bytes of 234 and above are skipped to keep every letter equally likely.
  const letters: string[] = [];
  while (letters.length < 10) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      if (byte < 234 && letters.length < 10) letters.push(LETTERS[byte % 26]);
    }
  }
  const s = letters.join("");
  return `${s.slice(0, 3)}-${s.slice(3, 7)}-${s.slice(7)}`;
}

/**
 * Reads a meeting code from what someone typed or pasted: the code itself, with any case
 * or spacing, or a full invite link. Returns null if there is no valid code in it.
 */
export function parseRoomInput(input: string): RoomId | null {
  const text = input.trim();
  let candidate = text;
  try {
    const url = new URL(text);
    candidate = url.pathname.match(/\/room\/([^/]+)/)?.[1] ?? url.searchParams.get("id") ?? "";
  } catch {
    // Not a link; treat it as a typed code.
  }
  const code = candidate.toLowerCase().replace(/\s+/g, "");
  if (ROOM_ID_PATTERN.test(code)) return code;
  // Also accept the 10 letters without dashes.
  if (/^[a-z]{10}$/.test(code)) return `${code.slice(0, 3)}-${code.slice(3, 7)}-${code.slice(7)}`;
  return null;
}

/** A media server object's ID (transport, producer, consumer): mediasoup makes UUIDs. */
export function isMediaId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}

export function isMediaKind(value: unknown): value is MediaKind {
  return value === "audio" || value === "video";
}

/** Each source and the kind of media it carries. */
export const SOURCE_KINDS: Record<MediaSource, MediaKind> = {
  mic: "audio",
  camera: "video",
  screen: "video",
  "screen-audio": "audio",
};

export function isMediaSource(value: unknown): value is MediaSource {
  return typeof value === "string" && Object.hasOwn(SOURCE_KINDS, value);
}

/**
 * Cameras are sent in this many sizes at once (simulcast), smallest first: each person receives the size
 * that fits how big they show it, and a smaller one when their connection can't carry it.
 */
export const SIMULCAST_LAYERS = 3;

/** The sources a screen share is made of: ending a share closes both. */
export const SHARE_SOURCES: readonly MediaSource[] = ["screen", "screen-audio"];

/** A plain JSON object, as mediasoup's parameter objects are; mediasoup checks what is inside. */
export function isMediasoupObject(value: unknown): value is MediasoupObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Checks a microphone/camera state that came over the network. */
export function isMediaState(value: unknown): value is MediaState {
  if (typeof value !== "object" || value === null) return false;
  const { audio, video } = value as Record<string, unknown>;
  return typeof audio === "boolean" && typeof video === "boolean";
}

// --- Reactions: the only ones the server passes on.

export const REACTIONS = ["👍", "❤️", "😂", "😮", "👏", "🎉"] as const;
export type Reaction = (typeof REACTIONS)[number];

/** What each reaction means, for screen readers and button labels. */
export const REACTION_NAMES: Record<Reaction, string> = {
  "👍": "thumbs up",
  "❤️": "heart",
  "😂": "laughing",
  "😮": "surprised",
  "👏": "clapping",
  "🎉": "celebrating",
};

export function isReaction(value: unknown): value is Reaction {
  return typeof value === "string" && (REACTIONS as readonly string[]).includes(value);
}

// --- Roles

const ROLES: readonly Role[] = ["host", "moderator", "participant"];

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

/**
 * Whether `actor` may mute, lower the hand of, or remove `target`: the host may act on anyone else, a
 * moderator on participants only. The server decides by this; the web app uses it to offer only
 * what will be allowed.
 */
export const canModerate = (actor: { id: string; role: Role }, target: { id: string; role: Role }): boolean =>
  actor.id !== target.id && (actor.role === "host" || (actor.role === "moderator" && target.role === "participant"));

/** Whether someone with this role may admit and deny people in the waiting room: the host and moderators. */
export const canAdmit = (role: Role): boolean => role === "host" || role === "moderator";

/** How many people may wait to join one meeting at a time; more are refused ("waiting-full"). */
export const WAITING_ROOM_LIMIT = 50;

/** What a role is called on screen. */
export const ROLE_NAMES: Record<Role, string> = { host: "Host", moderator: "Moderator", participant: "Participant" };

// --- Chat: the same rule in the message box and on the server.

export const CHAT_MESSAGE_MAX_LENGTH = 1000;

/** Control characters other than tab and line break, and the ones that reverse the direction of text. */
// eslint-disable-next-line no-control-regex
const CHAT_HIDDEN_CHARACTERS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F‪-‮⁦-⁩]/g;

/**
 * A chat message's text as it will be shown: invisible control characters removed (direction
 * overrides included, so a message cannot make text appear reversed), Windows line breaks made plain,
 * at most one empty line in a row, and spaces trimmed from both ends. Null if that leaves nothing, or
 * more than CHAT_MESSAGE_MAX_LENGTH characters.
 */
export function cleanChatText(value: unknown): string | null {
  // Far too long already: no need to clean it to know.
  if (typeof value !== "string" || value.length > CHAT_MESSAGE_MAX_LENGTH * 4) return null;
  const text = value
    .replace(/\r\n?/g, "\n")
    .replace(CHAT_HIDDEN_CHARACTERS, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > 0 && text.length <= CHAT_MESSAGE_MAX_LENGTH ? text : null;
}

// --- Files and notes (roadmap 3.7): the same rules in the page and on the server.

export const FILE_NAME_MAX_LENGTH = 200;
export const NOTES_MAX_LENGTH = 20_000;

/**
 * A shared file's name as it will be shown and downloaded: no folders, no hidden characters, spaces
 * collapsed, at most FILE_NAME_MAX_LENGTH characters (the extension kept). "file" if nothing is left.
 */
export function cleanFileName(value: unknown): string {
  if (typeof value !== "string") return "file";
  const base = value.slice(-1000).split(/[\\/]/).pop() ?? "";
  let name = base.replace(CHAT_HIDDEN_CHARACTERS, "").replace(/\s+/g, " ").trim();
  // Names like "." or ".." are folders, not files.
  if (/^\.+$/.test(name)) name = "";
  if (name.length > FILE_NAME_MAX_LENGTH) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : "";
    name = name.slice(0, FILE_NAME_MAX_LENGTH - ext.length) + ext;
  }
  return name || "file";
}

/**
 * Meeting notes as they will be kept: plain text with Windows line breaks made plain and hidden
 * characters removed (tabs and line breaks stay). Null if not text or over NOTES_MAX_LENGTH.
 */
export function cleanNotes(value: unknown): string | null {
  if (typeof value !== "string" || value.length > NOTES_MAX_LENGTH * 2) return null;
  const text = value.replace(/\r\n?/g, "\n").replace(CHAT_HIDDEN_CHARACTERS, "");
  return text.length <= NOTES_MAX_LENGTH ? text : null;
}

/** Where two texts start to differ, and how much they share at the end without overlapping that. */
function changedRegion(a: string, b: string) {
  let start = 0;
  const shortest = Math.min(a.length, b.length);
  while (start < shortest && a[start] === b[start]) start++;
  let end = 0;
  while (end < shortest - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return { start, end };
}

/**
 * Merges two edits made to the same notes at once. `base` is the version both started from, `mine` is
 * this page's text, `theirs` the version the server has now. Each edit is taken as one changed stretch
 * of text (which is what typing between two sends is). Edits in different places both survive; when
 * they overlap, theirs is kept and the text typed here goes right after it, so no typing is lost.
 */
export function rebaseEdit(base: string, mine: string, theirs: string): string {
  if (mine === base) return theirs;
  if (theirs === base || theirs === mine) return mine;
  const ours = changedRegion(base, mine);
  const their = changedRegion(base, theirs);
  const inserted = mine.slice(ours.start, mine.length - ours.end);
  const oursEnd = base.length - ours.end;
  const theirEnd = base.length - their.end;
  // Ours lies entirely before theirs: positions before their change are the same in both. (Starting
  // at the same place counts as after: theirs reached the server first.)
  if (oursEnd <= their.start && ours.start < their.start)
    return theirs.slice(0, ours.start) + inserted + theirs.slice(oursEnd);
  // Ours lies entirely after theirs: shift by how much their change grew or shrank the text.
  if (ours.start >= theirEnd) {
    const shift = theirs.length - base.length;
    return theirs.slice(0, ours.start + shift) + inserted + theirs.slice(oursEnd + shift);
  }
  // Both changed the same stretch: keep theirs, then what was typed here.
  const at = theirs.length - their.end;
  return theirs.slice(0, at) + inserted + theirs.slice(at);
}

// --- Accounts: the same rules in the sign-up form and on the server (the database enforces them too).

export const EMAIL_MAX_LENGTH = 254;
export const PASSWORD_MIN_LENGTH = 8;
/** Long passphrases are welcome; the cap only stops absurdly large inputs to the password hash. */
export const PASSWORD_MAX_LENGTH = 128;
export const DISPLAY_NAME_MAX_LENGTH = 80;

/** Trims spaces; capital letters are kept as typed (the server compares emails without case). */
export function normalizeEmail(email: string): string {
  return email.trim();
}

/** A deliberately loose check (something@something.something): only sending an email proves an address. */
export function emailProblem(email: string): string | null {
  const value = normalizeEmail(email);
  if (!value) return "Enter your email address.";
  if (value.length > EMAIL_MAX_LENGTH || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
    return "Enter a valid email address, like name@example.com.";
  return null;
}

export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) return `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
  if (password.length > PASSWORD_MAX_LENGTH) return `Use at most ${PASSWORD_MAX_LENGTH} characters.`;
  return null;
}

export function displayNameProblem(name: string): string | null {
  const value = name.trim();
  if (!value) return "Enter your name.";
  if (value.length > DISPLAY_NAME_MAX_LENGTH) return `Use at most ${DISPLAY_NAME_MAX_LENGTH} characters.`;
  return null;
}

/** Every problem with a sign-up form, by field; empty when it can be sent. */
export function signupProblems(input: SignupRequest): Partial<Record<keyof SignupRequest, string>> {
  const problems: Partial<Record<keyof SignupRequest, string>> = {};
  const email = emailProblem(input.email);
  const password = passwordProblem(input.password);
  const displayName = displayNameProblem(input.displayName);
  if (email) problems.email = email;
  if (password) problems.password = password;
  if (displayName) problems.displayName = displayName;
  return problems;
}

/**
 * Where to go after signing in, from a ?next= parameter: only a path on this site, so a crafted
 * link cannot send someone to another site after they sign in.
 */
export function safeNextPath(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.includes("\\")) return "/";
  return next;
}

// --- Scheduled and recurring meetings (roadmap 3.5), used by the server and the web app.
//
// A scheduled meeting has a start, a length and a time zone, and may repeat. Every occurrence uses the
// same meeting code and link. Repeats are worked out in the meeting's own time zone, so a weekly 10:00
// meeting stays at 10:00 local time across daylight-saving changes.

export const RECURRENCES: readonly Recurrence[] = ["daily", "weekdays", "weekly", "monthly"];

export const RECURRENCE_NAMES: Record<Recurrence, string> = {
  daily: "Every day",
  weekdays: "Every weekday (Monday to Friday)",
  weekly: "Every week",
  monthly: "Every month",
};

export const TITLE_MAX_LENGTH = 200;

/**
 * A meeting title as it will be shown: one line, hidden characters removed, spaces collapsed and
 * trimmed. Null for no title (empty); undefined if it is not text or longer than TITLE_MAX_LENGTH.
 */
export function cleanTitle(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > TITLE_MAX_LENGTH * 4) return undefined;
  const title = value.replace(CHAT_HIDDEN_CHARACTERS, "").replace(/\s+/g, " ").trim();
  if (title.length === 0) return null;
  return title.length <= TITLE_MAX_LENGTH ? title : undefined;
}
export const DURATION_MAX_MINUTES = 24 * 60;

export function isRecurrence(value: unknown): value is Recurrence {
  return typeof value === "string" && (RECURRENCES as readonly string[]).includes(value);
}

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const isDate = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));

/** Checks a schedule that came over the network: the cleaned schedule, or which field is wrong. */
export function checkSchedule(input: unknown): { ok: true; schedule: Schedule } | { ok: false; field: string } {
  const s = (input ?? {}) as Record<string, unknown>;
  if (!isDate(s.startsAt)) return { ok: false, field: "startsAt" };
  const duration = s.durationMinutes;
  if (typeof duration !== "number" || !Number.isInteger(duration) || duration < 5 || duration > DURATION_MAX_MINUTES)
    return { ok: false, field: "durationMinutes" };
  if (!isTimeZone(s.timeZone)) return { ok: false, field: "timeZone" };
  const recurrence = s.recurrence ?? null;
  if (recurrence !== null && !isRecurrence(recurrence)) return { ok: false, field: "recurrence" };
  const until = s.repeatUntil ?? null;
  if (until !== null && (!isDate(until) || recurrence === null || Date.parse(until) < Date.parse(s.startsAt)))
    return { ok: false, field: "repeatUntil" };
  return {
    ok: true,
    schedule: {
      startsAt: new Date(s.startsAt).toISOString(),
      durationMinutes: duration,
      timeZone: s.timeZone,
      recurrence,
      repeatUntil: until === null ? null : new Date(until).toISOString(),
    },
  };
}

// --- Time zones, with the browser's and Node's own Intl data.

export type Wall = { year: number; month: number; day: number; hour: number; minute: number; weekday: number };

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** The local date and time in a time zone at an instant. Month is 1–12; weekday 0 is Sunday. */
const formatters = new Map<string, Intl.DateTimeFormat>();

export function wallTime(at: Date, timeZone: string): Wall {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
    });
    formatters.set(timeZone, format);
  }
  const parts = format.formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    weekday: WEEKDAYS.indexOf(get("weekday")),
  };
}

/** The instant a local date and time happens in a time zone (the later one if it happens twice). */
export function fromWallTime(w: Omit<Wall, "weekday">, timeZone: string): Date {
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
  // Guess, see how far off the local time comes out, correct; twice covers daylight-saving changes.
  let guess = asUtc;
  for (let i = 0; i < 2; i++) {
    const seen = wallTime(new Date(guess), timeZone);
    const seenUtc = Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute);
    guess += asUtc - seenUtc;
  }
  return new Date(guess);
}

/** The local date `days` after a local date (any number of days, across months and years). */
function addDays(w: Wall, days: number): Wall {
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day + days));
  return { ...w, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
}

/** The same day of the month `months` later; a month without that day (31st) is skipped. */
function addMonths(w: Wall, months: number): Wall | null {
  const total = w.year * 12 + (w.month - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (w.day > daysInMonth) return null;
  return { ...w, year, month, weekday: new Date(Date.UTC(year, month - 1, w.day)).getUTCDay() };
}

/**
 * The occurrences of a schedule, in order, starting with the first. Stops at `repeatUntil`, or after
 * `limit` occurrences (repeats can be endless).
 */
export function* occurrences(schedule: Schedule, limit = 1000): Generator<Date> {
  const first = new Date(schedule.startsAt);
  const until = schedule.repeatUntil ? new Date(schedule.repeatUntil).getTime() : Infinity;
  const start = wallTime(first, schedule.timeZone);
  let produced = 0;
  for (let n = 0; produced < limit; n++) {
    let local: Wall | null;
    switch (schedule.recurrence) {
      case null:
        if (n > 0) return;
        local = start;
        break;
      case "daily":
        local = addDays(start, n);
        break;
      case "weekdays":
        local = addDays(start, n);
        if (local.weekday === 0 || local.weekday === 6) continue;
        break;
      case "weekly":
        local = addDays(start, 7 * n);
        break;
      case "monthly":
        local = addMonths(start, n);
        // A missing day (the 31st in a 30-day month): skip that month, but not forever.
        if (!local) {
          if (n > 1200) return;
          continue;
        }
        break;
    }
    const at = n === 0 ? first : fromWallTime(local, schedule.timeZone);
    if (at.getTime() > until) return;
    produced++;
    yield at;
  }
}

/**
 * The occurrence going on at `now`, or else the next one to start; null when none is left. An
 * occurrence is going on from its start until its end (start plus duration).
 */
export function nextOccurrence(schedule: Schedule, now = new Date()): { start: Date; end: Date } | null {
  const length = schedule.durationMinutes * 60_000;
  for (const start of occurrences(schedule, 100_000)) {
    const end = new Date(start.getTime() + length);
    if (end.getTime() > now.getTime()) return { start, end };
  }
  return null;
}
