// Shared by apps/signaling and apps/web. Node runs this file as-is (type stripping), so it holds
// all runtime code; other files may only contribute types, which are erased.

export type * from "./events.js";

import type { SignalData } from "./events.js";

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
