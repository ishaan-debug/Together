// Meeting history (roadmap 3.5): each time a meeting's room is open is a session, saved with who
// attended, what was said in the chat, the files shared and the notes (3.7), and for each attendee
// their talk time and connection quality (3.10). Recordings (3.8) are saved by media/recorder.ts.
//
// rooms.ts calls these as things happen and never waits for them: the meeting carries on if the
// database is slow or down, and only the history is incomplete (the failure is logged). Each room's
// writes run one after another, in the order they happened, so an attendee is never saved before the
// session they belong to.

import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { ChatMessage, ParticipantId, RoomId } from "@together/shared";

import { config } from "../config.js";
import { db } from "../db/index.js";
import { chatMessages, meetingAttendees, meetingFiles, meetings, meetingSessions, recordings } from "../db/schema.js";
import { deleteObjects, fileKey, recordingKey } from "../storage.js";

/** Notes are saved this long after the last change, so typing is not one write per keystroke. */
export const NOTES_SAVE_DELAY_MS = 5000;

type OpenSession = {
  /** The session's ID once it is saved; null if it could not be. */
  id: Promise<string | null>;
  /** The last write queued for this room. */
  queue: Promise<void>;
  /** Notes waiting to be saved, and the timer that saves them. */
  notes?: { text: string; timer: NodeJS.Timeout };
};

const open = new Map<RoomId, OpenSession>();

const failed = (what: string) => (error: unknown) =>
  console.error(`Meeting history: ${what} failed:`, (error as Error).message ?? error);

/** Queues a write for a room's session; nothing happens if the session was never saved. */
function later(roomId: RoomId, what: string, write: (sessionId: string) => Promise<unknown>) {
  const session = open.get(roomId);
  if (!session) return;
  session.queue = session.queue.then(async () => {
    const id = await session.id;
    if (id) await write(id).catch(failed(what));
  });
}

/** The ID of the room's session, once saved; null if there is none (the database was unreachable). */
export async function sessionIdOf(roomId: RoomId): Promise<string | null> {
  return (await open.get(roomId)?.id) ?? null;
}

/** Queues saving the room's notes now, if a change is waiting. */
function saveNotes(roomId: RoomId) {
  const session = open.get(roomId);
  const pending = session?.notes;
  if (!pending) return;
  clearTimeout(pending.timer);
  session.notes = undefined;
  later(roomId, "saving the notes", (sessionId) =>
    db
      .update(meetingSessions)
      .set({ notes: pending.text, notesUpdatedAt: sql`now()` })
      .where(eq(meetingSessions.id, sessionId)),
  );
}

/** The room's notes changed: they are saved NOTES_SAVE_DELAY_MS after the last change. */
export function notesChanged(roomId: RoomId, text: string) {
  const session = open.get(roomId);
  if (!session) return;
  if (session.notes) clearTimeout(session.notes.timer);
  session.notes = { text, timer: setTimeout(() => saveNotes(roomId), NOTES_SAVE_DELAY_MS) };
  session.notes.timer.unref();
}

/** The first person is in: a new session of the meeting with this code. */
export function roomOpened(roomId: RoomId) {
  const id = (async () => {
    const [meeting] = await db.select({ id: meetings.id }).from(meetings).where(eq(meetings.code, roomId));
    if (!meeting) return null;
    const [row] = await db
      .insert(meetingSessions)
      .values({ meetingId: meeting.id, serverId: config.cluster.serverId })
      .returning({ id: meetingSessions.id });
    return row?.id ?? null;
  })().catch((error: unknown) => {
    failed("starting a session")(error);
    return null;
  });
  open.set(roomId, { id, queue: id.then(() => undefined) });
}

/** Someone is in the room (a newcomer, or someone admitted from the waiting room). */
export function attended(roomId: RoomId, who: { id: ParticipantId; userId: string | null; name: string }) {
  later(roomId, "saving an attendee", (sessionId) =>
    db
      .insert(meetingAttendees)
      .values({ sessionId, participantId: who.id, userId: who.userId, name: who.name })
      .onConflictDoUpdate({
        target: [meetingAttendees.sessionId, meetingAttendees.participantId],
        set: { leftAt: null },
      }),
  );
}

/** What the server measured about someone while they were in the meeting (roadmap 3.10). */
export type AttendeeStats = { talkMs: number; quality: { good: number; weak: number; poor: number } };

/** Someone left for good (not a dropped connection that came back), with what was measured. */
export function attendeeLeft(roomId: RoomId, participantId: ParticipantId, stats: AttendeeStats) {
  later(roomId, "noting who left", (sessionId) =>
    db
      .update(meetingAttendees)
      .set({
        leftAt: sql`now()`,
        talkMs: stats.talkMs,
        qualityGood: stats.quality.good,
        qualityWeak: stats.quality.weak,
        qualityPoor: stats.quality.poor,
      })
      .where(and(eq(meetingAttendees.sessionId, sessionId), eq(meetingAttendees.participantId, participantId))),
  );
}

/** A chat message was sent to the room. */
export function chatSent(roomId: RoomId, message: ChatMessage, senderUserId: string | null) {
  later(roomId, "saving a chat message", (sessionId) =>
    db.insert(chatMessages).values({
      id: message.id,
      sessionId,
      senderUserId,
      name: message.name,
      text: message.text,
      sentAt: new Date(message.sentAt),
      fileId: message.file?.id ?? null,
    }),
  );
}

/** The last person left: the session ends. */
export function roomClosed(roomId: RoomId) {
  // Notes still waiting are saved first.
  saveNotes(roomId);
  later(roomId, "ending a session", async (sessionId) => {
    await db
      .update(meetingSessions)
      .set({ endedAt: sql`now()` })
      .where(eq(meetingSessions.id, sessionId));
    await db
      .update(meetingAttendees)
      .set({ leftAt: sql`now()` })
      .where(and(eq(meetingAttendees.sessionId, sessionId), isNull(meetingAttendees.leftAt)));
  });
  open.delete(roomId);
}

/** Waits for every queued write (for a clean shutdown, and tests). */
export async function historySettled() {
  await Promise.all([...open.values()].map((s) => s.queue));
}

/**
 * At startup: sessions this server left open when it stopped (a crash, a restart) are ended, at the
 * time of their last activity, so history never shows a meeting going on for ever.
 */
export async function closeLeftoverSessions(): Promise<number> {
  const ended = await db
    .update(meetingSessions)
    .set({
      // greatest() skips nulls: a session with no chat ends when its last attendee joined.
      endedAt: sql`greatest(
        ${meetingSessions.startedAt},
        (select max(sent_at) from chat_messages where session_id = ${meetingSessions.id}),
        (select max(joined_at) from meeting_attendees where session_id = ${meetingSessions.id})
      )`,
    })
    .where(and(eq(meetingSessions.serverId, config.cluster.serverId), isNull(meetingSessions.endedAt)))
    .returning({ id: meetingSessions.id });
  if (ended.length > 0)
    await db
      .update(meetingAttendees)
      .set({ leftAt: sql`(select ended_at from meeting_sessions where id = ${meetingAttendees.sessionId})` })
      .where(
        and(
          isNull(meetingAttendees.leftAt),
          inArray(
            meetingAttendees.sessionId,
            ended.map((e) => e.id),
          ),
        ),
      );
  return ended.length;
}

/** History older than HISTORY_RETENTION_DAYS goes, with its attendees, chat and recordings (the foreign keys cascade). */
export async function deleteOldHistory(): Promise<number> {
  const cutoff = new Date(Date.now() - config.meetings.historyRetentionDays * 24 * 60 * 60 * 1000);
  const expired = await db
    .select({ id: meetingSessions.id })
    .from(meetingSessions)
    .where(lt(meetingSessions.endedAt, cutoff));
  return deleteSessions(expired.map((s) => s.id));
}

/**
 * Deletes sessions with everything in them. Their stored files and recordings go first: if the storage refuses, the
 * rows stay, so the next clean-up tries again and no file is left behind without a record of it.
 */
export async function deleteSessions(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const files = await db
    .select({ id: meetingFiles.id, sessionId: meetingFiles.sessionId })
    .from(meetingFiles)
    .where(inArray(meetingFiles.sessionId, ids));
  const videos = await db
    .select({ id: recordings.id, sessionId: recordings.sessionId })
    .from(recordings)
    .where(and(inArray(recordings.sessionId, ids), eq(recordings.status, "ready")));
  const keys = [...files.map((f) => fileKey(f.sessionId, f.id)), ...videos.map((r) => recordingKey(r.sessionId, r.id))];
  // Without storage settings the files cannot be reached (or never existed): only the rows go.
  if (keys.length > 0 && config.storage) await deleteObjects(keys);
  const deleted = await db
    .delete(meetingSessions)
    .where(inArray(meetingSessions.id, ids))
    .returning({ id: meetingSessions.id });
  return deleted.length;
}

/** Uploads asked for over an hour ago and never shared (the page closed, the upload failed) go. */
export async function deleteUnsharedFiles(): Promise<number> {
  const stale = await db
    .select({ id: meetingFiles.id, sessionId: meetingFiles.sessionId })
    .from(meetingFiles)
    .where(and(eq(meetingFiles.status, "pending"), lt(meetingFiles.createdAt, new Date(Date.now() - 60 * 60 * 1000))));
  if (stale.length === 0) return 0;
  if (config.storage) await deleteObjects(stale.map((f) => fileKey(f.sessionId, f.id)));
  await db.delete(meetingFiles).where(
    inArray(
      meetingFiles.id,
      stale.map((f) => f.id),
    ),
  );
  return stale.length;
}
