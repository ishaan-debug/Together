// Shared by apps/signaling and apps/web. Node runs this file as-is (type stripping), so it holds
// all runtime code; other files may only contribute types, which are erased.

export type * from "./events.js";
export type * from "./auth.js";
export type * from "./meetings.js";

import type { SignupRequest } from "./auth.js";
import type { MediaState, SignalData } from "./events.js";

/** A meeting code such as "abc-defg-hij": 10 lowercase letters, about 47 bits of randomness. */
export type RoomId = string;

/** One-to-one calls for now; the SFU in Phase 2 raises this. */
export const MAX_ROOM_SIZE = 2;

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

/** A call's session name: short, so it cannot be used to push large messages through the server. */
export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}

/** Checks an offer or answer that came over the network before anything uses it. */
export function isSignalData(data: unknown): data is SignalData {
  if (typeof data !== "object" || data === null) return false;
  const { type, sdp } = data as Record<string, unknown>;
  return (type === "offer" || type === "answer") && typeof sdp === "string" && sdp.length > 0;
}

/** Checks a microphone/camera state that came over the network. */
export function isMediaState(value: unknown): value is MediaState {
  if (typeof value !== "object" || value === null) return false;
  const { audio, video } = value as Record<string, unknown>;
  return typeof audio === "boolean" && typeof video === "boolean";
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
