// Shared by apps/signaling and apps/web. Node runs this file as-is (type stripping), so it holds
// all runtime code; other files may only contribute types, which are erased.

export type * from "./events.js";
export type * from "./auth.js";
export type * from "./meetings.js";

import type { SignupRequest } from "./auth.js";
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
