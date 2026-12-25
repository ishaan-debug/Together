// A meeting's shared notes (roadmap 3.7): one plain-text pad per meeting session that everyone in the
// meeting can read and edit.
//
// The notes live in memory with the room, like its chat, and are saved with its history a few seconds
// after each change (meetings/history.ts). Each change names the version it was made on; if someone
// else changed the notes meanwhile it is refused as a "conflict" with the latest notes, and the page
// merges its edit into them (rebaseEdit in @together/shared) and sends again. So nobody's typing is
// overwritten.

import { cleanNotes, type Notes, type NotesReply, type RoomId } from "@together/shared";

import { notesChanged } from "./meetings/history.js";

const notes = new Map<RoomId, Notes>();

const EMPTY: Notes = { text: "", version: 0 };

/** The room's notes now. */
export const notesOf = (roomId: RoomId): Notes => notes.get(roomId) ?? EMPTY;

/** Applies an edit if it was made on the latest version. Returns the reply, and the notes if they changed. */
export function editNotes(roomId: RoomId, payload: unknown): { reply: NotesReply; changed?: Notes } {
  const input = (payload ?? {}) as { text?: unknown; base?: unknown };
  if (typeof input.base !== "number" || !Number.isInteger(input.base) || input.base < 0)
    return { reply: { ok: false, error: "invalid" } };
  if (typeof input.text !== "string") return { reply: { ok: false, error: "invalid" } };
  const text = cleanNotes(input.text);
  if (text === null) return { reply: { ok: false, error: "too-long" } };
  const current = notesOf(roomId);
  if (input.base !== current.version) return { reply: { ok: false, error: "conflict", notes: current } };
  // Nothing changed: no new version, nobody to tell.
  if (text === current.text) return { reply: { ok: true, version: current.version } };
  const changed = { text, version: current.version + 1 };
  notes.set(roomId, changed);
  notesChanged(roomId, text);
  return { reply: { ok: true, version: changed.version }, changed };
}

/** The room has emptied: its notes are saved with its history and go from memory. */
export function forgetNotes(roomId: RoomId) {
  notes.delete(roomId);
}
