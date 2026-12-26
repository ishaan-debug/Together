// The meetings API, under /meetings (the list of routes is in packages/shared/src/meetings.ts).
//
// Guests may start, open and join meetings. A Bearer access token makes the caller the meeting's
// creator, and puts the account's name in the join token (and, for the creator, the claim that makes
// them host). Scheduling, "my meetings", history, changing and deleting need an account.

import express, { type Request } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { and, asc, desc, eq, exists, isNotNull, lt, or, sql } from "drizzle-orm";
import {
  checkSchedule,
  cleanTitle,
  generateRoomId,
  isRoomId,
  nextOccurrence,
  type FileLinkResponse,
  type HistoryDetail,
  type HistoryRecording,
  type HistoryResponse,
  type HistorySummary,
  type JoinTicket,
  type MeetingInfo,
  type MeetingRequest,
  type MeetingResponse,
  type MyMeetingsResponse,
  type Schedule,
} from "@together/shared";

import { findById } from "../auth/routes.js";
import { signJoinToken } from "../auth/tokens.js";
import { serverFor } from "../cluster.js";
import { config } from "../config.js";
import { db } from "../db/index.js";
import {
  chatMessages,
  meetingAttendees,
  meetingFiles,
  meetings,
  meetingSessions,
  recordings,
  type Meeting,
  type Recording,
} from "../db/schema.js";
import { downloadLink, recordingKey, storageIsUp } from "../storage.js";
import { sharedFileLink } from "../files.js";
import { deleteSessions } from "./history.js";
import { ApiFailure, brokenConstraint, handle, limited, notSignedIn, optionalUser, requireUser } from "../http.js";

const GUEST_NAME = "Guest";
// A clash is about one in 10^14 per existing meeting; a few tries are plenty.
const CODE_ATTEMPTS = 5;

const notFound = () =>
  new ApiFailure(
    404,
    "meeting-not-found",
    "There's no meeting with this code. Check the link, or start a new meeting.",
  );

/** How many past sessions one history request returns. */
const HISTORY_PAGE = 30;
/** The most chat messages one session's history shows (the newest are kept). */
const HISTORY_CHAT_LIMIT = 5000;

const notYours = () =>
  new ApiFailure(403, "not-your-meeting", "Only the person who scheduled this meeting can change it.");
const sessionNotFound = () => new ApiFailure(404, "meeting-not-found", "There's no such meeting in your history.");
const invalid = (field: keyof Schedule | "title", message: string) =>
  new ApiFailure(400, "invalid-input", message, { [field]: message });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function scheduleOf(m: Meeting): Schedule | null {
  if (!m.startsAt || m.durationMinutes === null || !m.timeZone) return null;
  return {
    startsAt: m.startsAt.toISOString(),
    durationMinutes: m.durationMinutes,
    timeZone: m.timeZone,
    recurrence: (m.recurrence as Schedule["recurrence"]) ?? null,
    repeatUntil: m.repeatUntil?.toISOString() ?? null,
  };
}

const describe = (m: Meeting, userId: string | null): MeetingInfo => ({
  code: m.code,
  createdAt: m.createdAt.toISOString(),
  title: m.title,
  schedule: scheduleOf(m),
  mine: userId !== null && m.createdBy === userId,
});

const info = (m: Meeting, userId: string | null): MeetingResponse => ({ meeting: describe(m, userId) });

const SCHEDULE_PROBLEMS: Record<keyof Schedule, string> = {
  startsAt: "Choose when the meeting starts.",
  durationMinutes: "A meeting lasts from 5 minutes to 24 hours.",
  timeZone: "Choose a time zone.",
  recurrence: "Choose how often the meeting repeats.",
  repeatUntil: "The last day must come after the first meeting.",
};

/**
 * The changes asked for in a MeetingRequest body: only the fields present. A schedule needs an
 * account, and a one-off meeting cannot be scheduled for a time that is over.
 */
function readRequest(body: unknown, userId: string | null): { title?: string | null; schedule?: Schedule | null } {
  const input = (body && typeof body === "object" ? body : {}) as MeetingRequest;
  const changes: { title?: string | null; schedule?: Schedule | null } = {};
  if ("title" in input) {
    const title = cleanTitle(input.title);
    if (title === undefined) throw invalid("title", "A title is up to 200 characters.");
    changes.title = title;
  }
  if ("schedule" in input && input.schedule !== undefined) {
    if (input.schedule === null) changes.schedule = null;
    else {
      if (!userId) throw notSignedIn();
      const checked = checkSchedule(input.schedule);
      if (!checked.ok)
        throw invalid(checked.field as keyof Schedule, SCHEDULE_PROBLEMS[checked.field as keyof Schedule]);
      if (!nextOccurrence(checked.schedule)) throw invalid("startsAt", "That time has already passed.");
      changes.schedule = checked.schedule;
    }
  }
  return changes;
}

/** The database columns for a schedule (all null when it is removed). */
const scheduleColumns = (schedule: Schedule | null) => ({
  startsAt: schedule ? new Date(schedule.startsAt) : null,
  durationMinutes: schedule?.durationMinutes ?? null,
  timeZone: schedule?.timeZone ?? null,
  recurrence: schedule?.recurrence ?? null,
  repeatUntil: schedule?.repeatUntil ? new Date(schedule.repeatUntil) : null,
});

/** Sessions the user may see: of meetings they created, or that they attended signed in. */
const canSeeSession = (userId: string) =>
  or(
    eq(meetings.createdBy, userId),
    exists(
      db
        .select({ one: sql`1` })
        .from(meetingAttendees)
        .where(and(eq(meetingAttendees.sessionId, meetingSessions.id), eq(meetingAttendees.userId, userId))),
    ),
  );

const summaryColumns = {
  id: meetingSessions.id,
  code: meetings.code,
  title: meetings.title,
  startedAt: meetingSessions.startedAt,
  endedAt: meetingSessions.endedAt,
  attendeeCount: sql<number>`(select count(*)::int from meeting_attendees where session_id = ${meetingSessions.id})`,
  messageCount: sql<number>`(select count(*)::int from chat_messages where session_id = ${meetingSessions.id})`,
};

const DAY_MS = 24 * 60 * 60 * 1000;

const describeRecording = (r: Recording): HistoryRecording => ({
  id: r.id,
  status: r.status as HistoryRecording["status"],
  startedAt: r.startedAt.toISOString(),
  endedAt: r.endedAt?.toISOString() ?? null,
  by: r.startedByName,
  duration: r.durationSeconds,
  size: r.size,
  expiresAt: new Date((r.endedAt ?? r.startedAt).getTime() + config.recording.retentionDays * DAY_MS).toISOString(),
  transcript:
    r.transcriptStatus === "ready"
      ? { status: "ready", segments: r.transcript ?? [] }
      : { status: r.transcriptStatus as "off" | "pending" | "failed" },
});

const summary = (row: {
  id: string;
  code: string;
  title: string | null;
  startedAt: Date;
  endedAt: Date | null;
  attendeeCount: number;
  messageCount: number;
}): HistorySummary => ({
  ...row,
  startedAt: row.startedAt.toISOString(),
  endedAt: row.endedAt?.toISOString() ?? null,
});

const byAddress = (req: Request) => ipKeyGenerator(req.ip ?? "");

const createLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: config.meetings.createdPerHour,
  keyGenerator: byAddress,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: limited("Too many meetings started from this network. Try again later."),
});

// Codes have about 47 bits of randomness, and only failed lookups count, so guessing a meeting's code
// at this rate would take far longer than the meeting exists. Opening real meetings is never slowed.
const lookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: config.meetings.unknownLookupsPer15Min,
  skipSuccessfulRequests: true,
  keyGenerator: byAddress,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: limited("Too many meeting codes that don't exist. Wait a few minutes and try again."),
});

/** The account a request is made with (from optionalUser), checked to still exist; null for a guest. */
async function caller(userId: string | null) {
  if (!userId) return null;
  const user = await findById(userId);
  // The token is valid but the account is gone: tell the page, which signs out and carries on as a guest.
  if (!user) throw notSignedIn();
  return user;
}

export function meetingsRouter() {
  const router = express.Router();
  router.use(express.json({ limit: "10kb" }));

  router.post(
    "/",
    createLimiter,
    optionalUser,
    handle(async (req, res) => {
      const user = await caller(res.locals.userId as string | null);
      const { title, schedule } = readRequest(req.body, user?.id ?? null);
      for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
        try {
          const [meeting] = await db
            .insert(meetings)
            .values({
              code: generateRoomId(),
              createdBy: user?.id ?? null,
              title: title ?? null,
              ...scheduleColumns(schedule ?? null),
            })
            .returning();
          res.status(201).json(info(meeting!, user?.id ?? null));
          return;
        } catch (error) {
          // The code is taken: the unique index decides, so two requests can never get the same one.
          if (brokenConstraint(error) !== "meetings_code_key") throw error;
        }
      }
      throw new Error(`No unused meeting code found in ${CODE_ATTEMPTS} attempts`);
    }),
  );

  // Before /:code, which would otherwise take these paths.
  router.get(
    "/mine",
    requireUser,
    handle(async (_req, res) => {
      const user = await caller(res.locals.userId as string);
      const rows = await db
        .select()
        .from(meetings)
        .where(and(eq(meetings.createdBy, user!.id), isNotNull(meetings.startsAt)))
        .orderBy(asc(meetings.startsAt))
        .limit(500);
      const now = new Date();
      // Meetings with an occurrence still to come, the soonest first.
      const upcoming = rows
        .map((m) => ({ m, next: nextOccurrence(scheduleOf(m)!, now) }))
        .filter((x) => x.next !== null)
        .sort((a, b) => a.next!.start.getTime() - b.next!.start.getTime());
      const body: MyMeetingsResponse = { meetings: upcoming.map((x) => describe(x.m, user!.id)) };
      res.json(body);
    }),
  );

  router.get(
    "/history",
    requireUser,
    handle(async (req, res) => {
      const user = await caller(res.locals.userId as string);
      const before = typeof req.query.before === "string" ? new Date(req.query.before) : null;
      if (before && Number.isNaN(before.getTime())) throw new ApiFailure(400, "invalid-input", "Bad ?before= time.");
      const rows = await db
        .select(summaryColumns)
        .from(meetingSessions)
        .innerJoin(meetings, eq(meetings.id, meetingSessions.meetingId))
        .where(and(canSeeSession(user!.id), before ? lt(meetingSessions.startedAt, before) : undefined))
        .orderBy(desc(meetingSessions.startedAt))
        .limit(HISTORY_PAGE + 1);
      const page = rows.slice(0, HISTORY_PAGE);
      const body: HistoryResponse = {
        sessions: page.map(summary),
        more: rows.length > HISTORY_PAGE ? page.at(-1)!.startedAt.toISOString() : null,
      };
      res.json(body);
    }),
  );

  router.get(
    "/history/:id",
    requireUser,
    handle(async (req, res) => {
      const user = await caller(res.locals.userId as string);
      const id = req.params.id;
      if (!UUID.test(id)) throw sessionNotFound();
      const [found] = await db
        .select({ ...summaryColumns, createdBy: meetings.createdBy })
        .from(meetingSessions)
        .innerJoin(meetings, eq(meetings.id, meetingSessions.meetingId))
        .where(and(eq(meetingSessions.id, id), canSeeSession(user!.id)));
      // Someone else's meeting looks the same as one that doesn't exist.
      if (!found) throw sessionNotFound();
      const { createdBy, ...row } = found;
      const [attendees, chat, [session], videos] = await Promise.all([
        db
          .select()
          .from(meetingAttendees)
          .where(eq(meetingAttendees.sessionId, id))
          .orderBy(asc(meetingAttendees.joinedAt)),
        db
          .select({
            id: chatMessages.id,
            name: chatMessages.name,
            text: chatMessages.text,
            sentAt: chatMessages.sentAt,
            fileId: meetingFiles.id,
            fileName: meetingFiles.name,
            fileSize: meetingFiles.size,
          })
          .from(chatMessages)
          .leftJoin(meetingFiles, eq(meetingFiles.id, chatMessages.fileId))
          .where(eq(chatMessages.sessionId, id))
          .orderBy(desc(chatMessages.sentAt))
          .limit(HISTORY_CHAT_LIMIT),
        db.select({ notes: meetingSessions.notes }).from(meetingSessions).where(eq(meetingSessions.id, id)),
        db.select().from(recordings).where(eq(recordings.sessionId, id)).orderBy(asc(recordings.startedAt)),
      ]);
      const body: HistoryDetail = {
        ...summary(row),
        attendees: attendees.map((a) => ({
          name: a.name,
          guest: a.userId === null,
          joinedAt: a.joinedAt.toISOString(),
          leftAt: a.leftAt?.toISOString() ?? null,
        })),
        chat: chat.reverse().map((m) => ({
          id: m.id,
          name: m.name,
          text: m.text,
          sentAt: m.sentAt.toISOString(),
          file: m.fileId && m.fileName && m.fileSize ? { id: m.fileId, name: m.fileName, size: m.fileSize } : null,
        })),
        notes: session?.notes ?? "",
        recordings: videos.map(describeRecording),
        // Talk time and connection quality are for the meeting's creator only (roadmap 3.10).
        analytics:
          createdBy === user!.id
            ? {
                people: attendees.map((a) => ({
                  name: a.name,
                  guest: a.userId === null,
                  joinedAt: a.joinedAt.toISOString(),
                  leftAt: a.leftAt?.toISOString() ?? null,
                  talkSeconds: Math.round(a.talkMs / 1000),
                  quality: { good: a.qualityGood, weak: a.qualityWeak, poor: a.qualityPoor },
                })),
              }
            : null,
      };
      res.json(body);
    }),
  );

  // A download link for a file shared in a past meeting, for the same people who may read its history.
  router.get(
    "/history/:id/files/:fileId",
    requireUser,
    handle(async (req, res) => {
      const user = await caller(res.locals.userId as string);
      const { id, fileId } = req.params;
      if (!UUID.test(id) || !UUID.test(fileId)) throw sessionNotFound();
      const [row] = await db
        .select({ id: meetingSessions.id })
        .from(meetingSessions)
        .innerJoin(meetings, eq(meetings.id, meetingSessions.meetingId))
        .where(and(eq(meetingSessions.id, id), canSeeSession(user!.id)));
      if (!row) throw sessionNotFound();
      const url = await sharedFileLink(id, fileId);
      if (url === "not-found") throw new ApiFailure(404, "meeting-not-found", "That file isn't in this meeting.");
      if (url === "unavailable" || url === "invalid")
        throw new ApiFailure(503, "unavailable", "Files can't be fetched right now. Try again later.");
      const body: FileLinkResponse = { url };
      res.json(body);
    }),
  );

  // A download link for a recording of a past meeting, for the same people who may read its history.
  router.get(
    "/history/:id/recordings/:recordingId",
    requireUser,
    handle(async (req, res) => {
      const user = await caller(res.locals.userId as string);
      const { id, recordingId } = req.params;
      if (!UUID.test(id) || !UUID.test(recordingId)) throw sessionNotFound();
      const [row] = await db
        .select({ startedAt: recordings.startedAt, title: meetings.title, code: meetings.code })
        .from(recordings)
        .innerJoin(meetingSessions, eq(meetingSessions.id, recordings.sessionId))
        .innerJoin(meetings, eq(meetings.id, meetingSessions.meetingId))
        .where(
          and(
            eq(recordings.id, recordingId),
            eq(recordings.sessionId, id),
            eq(recordings.status, "ready"),
            canSeeSession(user!.id),
          ),
        );
      if (!row) throw new ApiFailure(404, "meeting-not-found", "That recording isn't available.");
      if (!storageIsUp())
        throw new ApiFailure(503, "unavailable", "Recordings can't be fetched right now. Try again later.");
      // e.g. "Weekly planning 2026-12-25 14.30.mp4", in UTC.
      const when = row.startedAt.toISOString().slice(0, 16).replace("T", " ").replace(":", ".");
      const name = `${row.title ?? row.code} ${when}.mp4`.replace(/[\\/:*?"<>|]/g, "_");
      const body: FileLinkResponse = { url: await downloadLink(recordingKey(id, recordingId), name) };
      res.json(body);
    }),
  );

  router.get(
    "/:code",
    lookupLimiter,
    optionalUser,
    handle(async (req, res) => {
      const code = req.params.code;
      if (!isRoomId(code)) throw notFound();
      const [meeting] = await db.select().from(meetings).where(eq(meetings.code, code));
      if (!meeting) throw notFound();
      res.json(info(meeting, res.locals.userId as string | null));
    }),
  );

  /** The meeting with this code, if the caller created it. */
  const ownMeeting = async (code: string, userId: string) => {
    if (!isRoomId(code)) throw notFound();
    const [meeting] = await db.select().from(meetings).where(eq(meetings.code, code));
    if (!meeting) throw notFound();
    if (meeting.createdBy !== userId) throw notYours();
    return meeting;
  };

  router.patch(
    "/:code",
    requireUser,
    handle(async (req, res) => {
      const user = await caller(res.locals.userId as string);
      const current = await ownMeeting(req.params.code, user!.id);
      const { title, schedule } = readRequest(req.body, user!.id);
      if (title === undefined && schedule === undefined) {
        res.json(info(current, user!.id));
        return;
      }
      const [meeting] = await db
        .update(meetings)
        .set({
          ...(title !== undefined && { title }),
          ...(schedule !== undefined && scheduleColumns(schedule)),
        })
        .where(eq(meetings.code, req.params.code))
        .returning();
      if (!meeting) throw notFound();
      res.json(info(meeting, user!.id));
    }),
  );

  // Its history goes with it, shared files first (if the storage refuses, nothing is deleted, so no
  // file is left without a record). Anyone in the room stays until they leave.
  router.delete(
    "/:code",
    requireUser,
    handle(async (req, res) => {
      const user = await caller(res.locals.userId as string);
      const meeting = await ownMeeting(req.params.code, user!.id);
      const sessions = await db
        .select({ id: meetingSessions.id })
        .from(meetingSessions)
        .where(eq(meetingSessions.meetingId, meeting.id));
      try {
        await deleteSessions(sessions.map((s) => s.id));
      } catch (error) {
        console.error("Deleting a meeting's files failed:", (error as Error).message);
        throw new ApiFailure(503, "unavailable", "The meeting's files couldn't be deleted. Try again later.");
      }
      await db.delete(meetings).where(eq(meetings.code, req.params.code));
      res.status(204).end();
    }),
  );

  router.post(
    "/:code/join",
    lookupLimiter,
    optionalUser,
    handle(async (req, res) => {
      const code = req.params.code;
      if (!isRoomId(code)) throw notFound();
      // Finding the meeting and noting that it is in use is one statement.
      const [meeting] = await db
        .update(meetings)
        .set({ lastUsedAt: sql`now()` })
        .where(eq(meetings.code, code))
        .returning({ code: meetings.code, createdBy: meetings.createdBy });
      if (!meeting) throw notFound();
      const user = await caller(res.locals.userId as string | null);
      const name = user?.displayName ?? GUEST_NAME;
      const body: JoinTicket = {
        token: await signJoinToken({
          roomId: meeting.code,
          name,
          userId: user?.id ?? null,
          // The account that started the meeting is its host whenever it is there.
          creator: !!user && meeting.createdBy === user.id,
        }),
        expiresIn: config.meetings.joinTokenTtlSeconds,
        name,
        server: (await serverFor(meeting.code)).url,
      };
      res.json(body);
    }),
  );

  return router;
}
