// The meetings API, under /meetings (see packages/shared/src/meetings.ts):
//   POST /meetings             → 201 { meeting }: a new meeting with a code the server picked
//   GET  /meetings/:code       → 200 { meeting }, 404 if there is no such meeting
//   POST /meetings/:code/join  → 200 JoinTicket: a short-lived token for the joinRoom event
//
// Guests may use all three. A Bearer access token makes the caller the meeting's creator, and puts
// the account's name in the join token (and, for the creator, the claim that makes them host).

import express, { type Request } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { eq, sql } from "drizzle-orm";
import { generateRoomId, isRoomId, type JoinTicket, type MeetingResponse } from "@together/shared";

import { findById } from "../auth/routes.js";
import { signJoinToken } from "../auth/tokens.js";
import { serverFor } from "../cluster.js";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { meetings, type Meeting } from "../db/schema.js";
import { ApiFailure, brokenConstraint, handle, limited, notSignedIn, optionalUser } from "../http.js";

const GUEST_NAME = "Guest";
// A clash is about one in 10^14 per existing meeting; a few tries are plenty.
const CODE_ATTEMPTS = 5;

const notFound = () =>
  new ApiFailure(
    404,
    "meeting-not-found",
    "There's no meeting with this code. Check the link, or start a new meeting.",
  );

const info = (m: Meeting): MeetingResponse => ({ meeting: { code: m.code, createdAt: m.createdAt.toISOString() } });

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

  router.post(
    "/",
    createLimiter,
    optionalUser,
    handle(async (_req, res) => {
      const user = await caller(res.locals.userId as string | null);
      for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
        try {
          const [meeting] = await db
            .insert(meetings)
            .values({ code: generateRoomId(), createdBy: user?.id ?? null })
            .returning();
          res.status(201).json(info(meeting!));
          return;
        } catch (error) {
          // The code is taken: the unique index decides, so two requests can never get the same one.
          if (brokenConstraint(error) !== "meetings_code_key") throw error;
        }
      }
      throw new Error(`No unused meeting code found in ${CODE_ATTEMPTS} attempts`);
    }),
  );

  router.get(
    "/:code",
    lookupLimiter,
    handle(async (req, res) => {
      const code = req.params.code;
      if (!isRoomId(code)) throw notFound();
      const [meeting] = await db.select().from(meetings).where(eq(meetings.code, code));
      if (!meeting) throw notFound();
      res.json(info(meeting));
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
