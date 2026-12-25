// The meetings API between apps/web and apps/signaling (types only).
//
//   POST   /meetings              → 201 MeetingResponse: a new meeting (MeetingRequest body, optional),
//                                    with a code the server picked
//   GET    /meetings/mine         → 200 MyMeetingsResponse: the caller's scheduled meetings
//   GET    /meetings/history      → 200 HistoryResponse: past meetings the caller attended or created
//   GET    /meetings/history/:id  → 200 HistoryDetail, or 404
//   GET    /meetings/history/:id/files/:fileId → 200 FileLinkResponse: download a file shared there
//   GET    /meetings/:code        → 200 MeetingResponse, or 404 if no such meeting
//   PATCH  /meetings/:code        → 200 MeetingResponse: change the title or schedule (creator only)
//   DELETE /meetings/:code        → 204: the meeting and its history go (creator only)
//   POST   /meetings/:code/join   → 200 JoinTicket: a short-lived token to send with joinRoom
//
// Starting, opening and joining work without an account. With `Authorization: Bearer <access token>`,
// a new meeting records its creator and a join token carries the account's name. Scheduling, "mine",
// history, changing and deleting need an account.

import type { SharedFile } from "./events.js";
import type { RoomId } from "./index.js";

export type MeetingInfo = {
  code: RoomId;
  /** ISO 8601. */
  createdAt: string;
  title: string | null;
  /** Null for a meeting that was started rather than scheduled. */
  schedule: Schedule | null;
  /** The caller created it (and so may change or delete it). */
  mine: boolean;
};

/** POST /meetings and PATCH /meetings/:code. A schedule needs an account; null removes it (PATCH). */
export type MeetingRequest = {
  title?: string | null;
  schedule?: Schedule | null;
};

export type MyMeetingsResponse = { meetings: MeetingInfo[] };

/** One time a meeting's room was open: from the first person in to the last one out. */
export type HistorySummary = {
  id: string;
  code: RoomId;
  title: string | null;
  /** ISO 8601. */
  startedAt: string;
  /** Null while the meeting is going on. */
  endedAt: string | null;
  attendeeCount: number;
  messageCount: number;
};

export type HistoryResponse = {
  sessions: HistorySummary[];
  /** Pass as ?before= for older sessions; null when there are none. */
  more: string | null;
};

export type HistoryAttendee = {
  name: string;
  guest: boolean;
  joinedAt: string;
  leftAt: string | null;
};

export type HistoryMessage = { id: string; name: string; text: string; sentAt: string; file: SharedFile | null };

export type HistoryDetail = HistorySummary & {
  attendees: HistoryAttendee[];
  chat: HistoryMessage[];
  /** The meeting's shared notes, as they were when it ended. */
  notes: string;
};

/** GET /meetings/history/:id/files/:fileId: a link that downloads the file, working for a few minutes. */
export type FileLinkResponse = { url: string };

export type MeetingResponse = { meeting: MeetingInfo };

/** Permission to join one meeting, for a few minutes. Send `token` with the joinRoom event. */
export type JoinTicket = {
  token: string;
  /** Seconds until the token expires; fetch a new one for every join. */
  expiresIn: number;
  /** The name the others will see. */
  name: string;
  /**
   * The signaling server holding the meeting, as a URL: connect Socket.IO there to join. With several
   * servers each meeting lives on one of them (roadmap 3.1).
   */
  server: string;
};

// Scheduled and recurring meetings (roadmap 3.5). The rules are in index.ts (checkSchedule, occurrences).

export type Recurrence = "daily" | "weekdays" | "weekly" | "monthly";

export type Schedule = {
  /** The first occurrence, ISO 8601 (UTC). */
  startsAt: string;
  durationMinutes: number;
  /** IANA name, e.g. "Europe/London": where the meeting's local time is kept. */
  timeZone: string;
  /** Null for a one-off meeting. */
  recurrence: Recurrence | null;
  /** The last day an occurrence may start, ISO 8601 (UTC), or null to repeat with no end. */
  repeatUntil: string | null;
};
