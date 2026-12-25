// Files shared in a meeting's chat (roadmap 3.7).
//
//   1. requestUpload: the server checks the request, records the file as "pending" and answers with a
//      signed form that lets the browser upload that one file, up to its size, straight to storage.
//   2. The browser uploads it.
//   3. shareFile: the server checks the stored file is there and no larger than asked, marks it
//      "shared" and posts it to the room as a chat message.
//   4. fileLink: anyone in the meeting gets a download link that works for a few minutes.
//
// A file belongs to the meeting session it was shared in, and is kept and deleted with that session's
// history (meetings/history.ts). The bytes never pass through this server.

import { and, count, eq } from "drizzle-orm";
import { cleanFileName, type FileError, type ParticipantId, type RoomId, type SharedFile } from "@together/shared";

import { config } from "./config.js";
import { db } from "./db/index.js";
import { meetingFiles } from "./db/schema.js";
import { sessionIdOf } from "./meetings/history.js";
import { deleteObjects, downloadLink, fileKey, storageIsUp, storedSize, uploadForm } from "./storage.js";

type Uploader = { id: ParticipantId; roomId: RoomId; userId: string | null; name: string };

/** Who may share each pending upload: the person who asked for it, in the meeting they asked in. */
const pending = new Map<string, { participantId: ParticipantId; roomId: RoomId }>();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A MIME type such as image/png; anything else is stored as application/octet-stream. */
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;

const failed = (what: string) => (error: unknown) => {
  console.error(`Files: ${what} failed:`, (error as Error).message ?? error);
  return "unavailable" as const;
};

/** What JoinSuccess says about file sharing here. */
export const fileSharing = () => (storageIsUp() ? { maxBytes: config.files.maxBytes } : null);

export async function requestUpload(
  who: Uploader,
  payload: unknown,
): Promise<{ fileId: string; form: { url: string; fields: Record<string, string> } } | FileError> {
  if (!storageIsUp()) return "unavailable";
  const input = (payload ?? {}) as { name?: unknown; size?: unknown; type?: unknown };
  if (typeof input.size !== "number" || !Number.isInteger(input.size) || input.size < 1) return "invalid";
  if (input.size > config.files.maxBytes) return "too-large";
  const contentType = typeof input.type === "string" && MIME.test(input.type) ? input.type : "application/octet-stream";
  const name = cleanFileName(input.name);
  const sessionId = await sessionIdOf(who.roomId);
  if (!sessionId) return "unavailable";
  try {
    const [{ files }] = (await db
      .select({ files: count() })
      .from(meetingFiles)
      .where(eq(meetingFiles.sessionId, sessionId))) as [{ files: number }];
    if (files >= config.files.perSession) return "too-many";
    const [row] = await db
      .insert(meetingFiles)
      .values({ sessionId, uploaderUserId: who.userId, uploaderName: who.name, name, size: input.size, contentType })
      .returning({ id: meetingFiles.id });
    const form = await uploadForm(fileKey(sessionId, row!.id), input.size, contentType);
    pending.set(row!.id, { participantId: who.id, roomId: who.roomId });
    return { fileId: row!.id, form };
  } catch (error) {
    return failed("preparing an upload")(error);
  }
}

/**
 * Confirms an upload: the file is stored, and no larger than was asked. Returns the file to post in
 * the chat (the caller posts it), or why not. Only the person who asked to upload it may share it.
 */
export async function confirmUpload(who: Uploader, payload: unknown): Promise<SharedFile | FileError> {
  const fileId = (payload as { fileId?: unknown } | null)?.fileId;
  if (typeof fileId !== "string" || !UUID.test(fileId)) return "invalid";
  const owner = pending.get(fileId);
  if (!owner || owner.participantId !== who.id || owner.roomId !== who.roomId) return "not-found";
  const sessionId = await sessionIdOf(who.roomId);
  if (!sessionId) return "unavailable";
  try {
    const [row] = await db
      .select()
      .from(meetingFiles)
      .where(and(eq(meetingFiles.id, fileId), eq(meetingFiles.sessionId, sessionId)));
    if (!row) return "not-found";
    const key = fileKey(sessionId, fileId);
    const size = await storedSize(key);
    if (size === null || size === 0) return "not-uploaded";
    if (size > row.size) {
      // The signed form caps the size, so this only happens with storage that ignores the cap.
      await deleteObjects([key]);
      return "too-large";
    }
    await db.update(meetingFiles).set({ status: "shared", size }).where(eq(meetingFiles.id, fileId));
    pending.delete(fileId);
    return { id: fileId, name: row.name, size };
  } catch (error) {
    return failed("sharing a file")(error);
  }
}

/** A download link for a file shared in the room's current session. */
export async function linkFor(roomId: RoomId, payload: unknown): Promise<string | FileError> {
  const fileId = (payload as { fileId?: unknown } | null)?.fileId;
  if (typeof fileId !== "string" || !UUID.test(fileId)) return "invalid";
  if (!storageIsUp()) return "unavailable";
  const sessionId = await sessionIdOf(roomId);
  if (!sessionId) return "unavailable";
  return sharedFileLink(sessionId, fileId);
}

/** A download link for a shared file of a session (also for history, which checks who may see it). */
export async function sharedFileLink(sessionId: string, fileId: string): Promise<string | FileError> {
  try {
    const [row] = await db
      .select({ name: meetingFiles.name })
      .from(meetingFiles)
      .where(
        and(eq(meetingFiles.id, fileId), eq(meetingFiles.sessionId, sessionId), eq(meetingFiles.status, "shared")),
      );
    if (!row) return "not-found";
    return await downloadLink(fileKey(sessionId, fileId), row.name);
  } catch (error) {
    return failed("making a download link")(error);
  }
}

/** The room has emptied: uploads still pending there can no longer be shared. */
export function forgetUploads(roomId: RoomId) {
  for (const [id, owner] of pending) if (owner.roomId === roomId) pending.delete(id);
}
