// The database tables, described in TypeScript. Drizzle checks queries against these types, and
// `npm run db:generate` turns changes here into a new SQL migration in apps/signaling/drizzle/.
//
// Rules that must never be broken (unique emails, valid meeting codes) are enforced by the database
// itself, not only by the app, so a bug or a manual edit cannot store bad data.

import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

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
  },
  (t) => [
    check("meetings_code_format", sql`${t.code} ~ '^[a-z]{3}-[a-z]{4}-[a-z]{3}$'`),
    check("meetings_title_length", sql`length(${t.title}) between 1 and 200`),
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

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Meeting = typeof meetings.$inferSelect;
export type NewMeeting = typeof meetings.$inferInsert;
