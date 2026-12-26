// The database tables, described in TypeScript. Drizzle checks queries against these types, and
// `npm run db:generate` turns changes here into a new SQL migration in apps/signaling/drizzle/.
//
// Rules that must never be broken (unique emails, valid meeting codes) are enforced by the database
// itself, not only by the app, so a bug or a manual edit cannot store bad data.

import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { TranscriptSegment } from "@together/shared";

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Stored as typed; unique regardless of capital letters (see the index below). */
    email: text("email").notNull(),
    displayName: text("display_name").notNull(),
    /** Null until the account has a password (sign-up arrives in 1.9). */
    passwordHash: text("password_hash"),
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    // Alice@Example.com and alice@example.com are the same account. Look users up by lower(email).
    uniqueIndex("users_email_lower_key").on(sql`lower(${t.email})`),
    // 254 characters is the longest address that can actually be delivered.
    check("users_email_format", sql`length(${t.email}) <= 254 and ${t.email} like '%_@_%'`),
    check("users_display_name_length", sql`length(trim(${t.displayName})) between 1 and 80`),
  ],
);

export const meetings = pgTable(
  "meetings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The code in the meeting link, like abc-defg-hij (the format of isRoomId in @together/shared). */
    code: text("code").notNull().unique("meetings_code_key"),
    /** Who started the meeting; null for guests, and kept as null if their account is deleted. */
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    title: text("title"),
    createdAt: createdAt(),
    /** When someone last joined; lets old, unused meetings be found and cleaned up. */
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
    // A scheduled meeting (roadmap 3.5): all four are set, or none. The rules are checkSchedule in
    // @together/shared; a repeating meeting keeps one code for every occurrence.
    startsAt: timestamp("starts_at", { withTimezone: true }),
    durationMinutes: integer("duration_minutes"),
    /** IANA name; repeats keep their local time in this zone across daylight-saving changes. */
    timeZone: text("time_zone"),
    /** daily, weekdays, weekly or monthly; null for a one-off. */
    recurrence: text("recurrence"),
    /** The last moment an occurrence may start; null repeats with no end. */
    repeatUntil: timestamp("repeat_until", { withTimezone: true }),
  },
  (t) => [
    check("meetings_code_format", sql`${t.code} ~ '^[a-z]{3}-[a-z]{4}-[a-z]{3}$'`),
    check("meetings_title_length", sql`length(${t.title}) between 1 and 200`),
    check(
      "meetings_schedule_complete",
      sql`(${t.startsAt} is null) = (${t.durationMinutes} is null) and (${t.startsAt} is null) = (${t.timeZone} is null)`,
    ),
    check("meetings_duration_range", sql`${t.durationMinutes} between 5 and 1440`),
    check("meetings_recurrence_known", sql`${t.recurrence} in ('daily', 'weekdays', 'weekly', 'monthly')`),
    check("meetings_repeat_needs_recurrence", sql`${t.repeatUntil} is null or ${t.recurrence} is not null`),
    check("meetings_recurrence_needs_start", sql`${t.recurrence} is null or ${t.startsAt} is not null`),
    // Scheduled meetings a user created, soonest first.
    index("meetings_scheduled_idx")
      .on(t.createdBy, t.startsAt)
      .where(sql`${t.startsAt} is not null`),
    // "My meetings" lists a user's meetings, newest first.
    index("meetings_created_by_idx").on(t.createdBy, t.createdAt.desc()),
  ],
);

/**
 * Sign-in sessions. Each refresh token is used once: refreshing marks it used and issues the next
 * one in the same family (one family per sign-in). If a used token is presented again, someone has a
 * copy of it, so the whole family is revoked and that sign-in ends everywhere.
 *
 * Only a SHA-256 hash of the token is stored, so a leaked database copy cannot be used to sign in.
 */
export const refreshTokens = pgTable(
  "refresh_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Shared by every token descended from one sign-in. */
    familyId: uuid("family_id").notNull(),
    tokenHash: text("token_hash").notNull().unique("refresh_tokens_token_hash_key"),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** Set when this token was exchanged for the next one. */
    usedAt: timestamp("used_at", { withTimezone: true }),
    /** Set on sign-out, or when reuse was detected. */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    index("refresh_tokens_family_idx").on(t.familyId),
    index("refresh_tokens_user_idx").on(t.userId),
    // For deleting expired tokens.
    index("refresh_tokens_expires_idx").on(t.expiresAt),
  ],
);

/**
 * Meeting history (roadmap 3.5): one row each time a meeting's room is open, from the first person in
 * to the last person out. Kept for HISTORY_RETENTION_DAYS after it ends, then deleted with its
 * attendees and chat.
 */
export const meetingSessions = pgTable(
  "meeting_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    /** Null while the room is open. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /** The signaling server that held the room, so a restarted server can close what it left open. */
    serverId: text("server_id").notNull(),
    /** The meeting's shared notes (roadmap 3.7), saved a few seconds after each change. */
    notes: text("notes").notNull().default(""),
    notesUpdatedAt: timestamp("notes_updated_at", { withTimezone: true }),
  },
  (t) => [
    index("meeting_sessions_meeting_idx").on(t.meetingId, t.startedAt.desc()),
    index("meeting_sessions_ended_idx").on(t.endedAt),
    index("meeting_sessions_open_idx")
      .on(t.serverId)
      .where(sql`${t.endedAt} is null`),
  ],
);

/**
 * Who was in a session. Everyone is counted, guests included (with no account); a person who leaves
 * and comes back is one row, with when they first joined. Someone whose call failed still joined.
 */
export const meetingAttendees = pgTable(
  "meeting_attendees",
  {
    sessionId: uuid("session_id")
      .notNull()
      .references(() => meetingSessions.id, { onDelete: "cascade" }),
    /** The participant's ID in the room, which a reconnect keeps. */
    participantId: uuid("participant_id").notNull(),
    /** Null for a guest; kept as null if the account is deleted. */
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    leftAt: timestamp("left_at", { withTimezone: true }),
    // Meeting analytics (roadmap 3.10), saved when they leave. Talk time is how long their microphone
    // carried speech; the quality counts are how many of the server's connection checks found it good,
    // weak or poor.
    talkMs: integer("talk_ms").notNull().default(0),
    qualityGood: integer("quality_good").notNull().default(0),
    qualityWeak: integer("quality_weak").notNull().default(0),
    qualityPoor: integer("quality_poor").notNull().default(0),
  },
  (t) => [
    primaryKey({ name: "meeting_attendees_pkey", columns: [t.sessionId, t.participantId] }),
    // "Meetings I was in": history is shown to attendees with an account.
    index("meeting_attendees_user_idx").on(t.userId),
  ],
);

/**
 * Files shared during a session (roadmap 3.7). The file itself is in S3-compatible storage, at
 * files/<session id>/<id>; this row says what it is. "pending" until the upload is confirmed and it is
 * posted in the chat, then "shared". Deleting a row does not delete the stored file: the clean-up
 * deletes both, the stored file first.
 */
export const meetingFiles = pgTable(
  "meeting_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => meetingSessions.id, { onDelete: "cascade" }),
    uploaderUserId: uuid("uploader_user_id").references(() => users.id, { onDelete: "set null" }),
    uploaderName: text("uploader_name").notNull(),
    name: text("name").notNull(),
    /** Bytes: the most the upload was allowed, then what was stored. */
    size: integer("size").notNull(),
    contentType: text("content_type").notNull(),
    status: text("status").notNull().default("pending"),
    createdAt: createdAt(),
  },
  (t) => [
    index("meeting_files_session_idx").on(t.sessionId),
    check("meeting_files_status_known", sql`${t.status} in ('pending', 'shared')`),
    check("meeting_files_size_positive", sql`${t.size} > 0`),
    // For deleting uploads that were never shared.
    index("meeting_files_pending_idx")
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending'`),
  ],
);

/**
 * Recordings of a session (roadmap 3.8). While "recording", each person's sound and video is saved on
 * the server that holds the meeting as it arrives; "processing" makes them into one MP4, stored at
 * recordings/<session id>/<id>.mp4; then "ready", or "failed". Deleted RECORDING_RETENTION_DAYS after
 * they end, the stored video first.
 */
export const recordings = pgTable(
  "recordings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => meetingSessions.id, { onDelete: "cascade" }),
    startedByName: text("started_by_name").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    status: text("status").notNull().default("recording"),
    /** The server recording it, so a restarted server can mark what it left unfinished as failed. */
    serverId: text("server_id").notNull(),
    durationSeconds: integer("duration_seconds"),
    size: bigint("size", { mode: "number" }),
    /** Roadmap 3.9: "off" (the server does not transcribe), "pending", "ready" or "failed". */
    transcriptStatus: text("transcript_status").notNull().default("off"),
    transcript: jsonb("transcript").$type<TranscriptSegment[]>(),
  },
  (t) => [
    index("recordings_session_idx").on(t.sessionId),
    index("recordings_ended_idx").on(t.endedAt),
    check("recordings_status_known", sql`${t.status} in ('recording', 'processing', 'ready', 'failed')`),
    check("recordings_transcript_status_known", sql`${t.transcriptStatus} in ('off', 'pending', 'ready', 'failed')`),
  ],
);

/** Chat sent during a session, kept with the session's history. */
export const chatMessages = pgTable(
  "chat_messages",
  {
    id: uuid("id").primaryKey(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => meetingSessions.id, { onDelete: "cascade" }),
    senderUserId: uuid("sender_user_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    text: text("text").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
    /** A file shared with the message. */
    fileId: uuid("file_id").references(() => meetingFiles.id, { onDelete: "set null" }),
  },
  (t) => [index("chat_messages_session_idx").on(t.sessionId, t.sentAt)],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Meeting = typeof meetings.$inferSelect;
export type NewMeeting = typeof meetings.$inferInsert;
export type MeetingSession = typeof meetingSessions.$inferSelect;
export type MeetingFile = typeof meetingFiles.$inferSelect;
export type Recording = typeof recordings.$inferSelect;
