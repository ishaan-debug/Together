// The account API, under /auth:
//   POST /auth/signup   { email, password, displayName }  → 201 AuthResponse, sets the refresh cookie
//   POST /auth/login    { email, password }               → 200 AuthResponse, sets the refresh cookie
//   POST /auth/refresh  (refresh cookie)                  → 200 AuthResponse, replaces the cookie
//   POST /auth/logout   (refresh cookie)                  → 204, ends the sign-in and clears the cookie
//   GET  /auth/me       (Authorization: Bearer …)         → 200 { user }

import express, { type Response } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { eq, sql } from "drizzle-orm";
import { emailProblem, normalizeEmail, signupProblems, type AuthResponse, type AuthUser } from "@together/shared";

import { config } from "../config.js";
import { db } from "../db/index.js";
import { users, type User } from "../db/schema.js";
import { ApiFailure, brokenConstraint, handle, limited, notSignedIn, requireUser } from "../http.js";
import { burnPasswordCheck, hashPassword, verifyPassword } from "./passwords.js";
import { endSession, rotateSession, startSession } from "./sessions.js";
import { signAccessToken } from "./tokens.js";

export const REFRESH_COOKIE = "together_refresh";
// The cookie is only sent to these routes, not with every request to the server.
const COOKIE_PATH = "/auth";

const publicUser = (user: User): AuthUser => ({ id: user.id, email: user.email, displayName: user.displayName });

async function signedIn(res: Response, user: User, refreshToken: string, status = 200) {
  res.cookie(REFRESH_COOKIE, refreshToken, {
    httpOnly: true,
    secure: config.auth.secureCookies,
    // Never sent with requests started by other sites, which also blocks cross-site request forgery.
    sameSite: "strict",
    path: COOKIE_PATH,
    maxAge: config.auth.refreshTokenTtlSeconds * 1000,
  });
  const body: AuthResponse = {
    user: publicUser(user),
    accessToken: await signAccessToken(user.id),
    expiresIn: config.auth.accessTokenTtlSeconds,
  };
  res.status(status).json(body);
}

function clearCookie(res: Response) {
  res.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    secure: config.auth.secureCookies,
    sameSite: "strict",
    path: COOKIE_PATH,
  });
}

const findByEmail = async (email: string) =>
  (
    await db
      .select()
      .from(users)
      .where(eq(sql`lower(${users.email})`, email.toLowerCase()))
  )[0];

export const findById = async (id: string) => (await db.select().from(users).where(eq(users.id, id)))[0];

/** Reads string fields from a JSON body; anything else counts as empty, so validation explains it. */
function stringFields<K extends string>(body: unknown, keys: K[]): Record<K, string> {
  const source = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  return Object.fromEntries(keys.map((k) => [k, typeof source[k] === "string" ? source[k] : ""])) as Record<K, string>;
}

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: config.auth.loginAttemptsPer15Min,
  // Only failed attempts count: guessing one account's password is slowed down, signing in is not.
  skipSuccessfulRequests: true,
  // Per account and network address, so one person's typos never lock out someone else.
  keyGenerator: (req) =>
    `${ipKeyGenerator(req.ip ?? "")}|${stringFields(req.body, ["email"]).email.trim().toLowerCase()}`,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: limited("Too many failed attempts. Wait a few minutes and try again."),
});

const signupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: config.auth.signupsPerHour,
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? ""),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: limited("Too many accounts created from this network. Try again later."),
});

export function authRouter() {
  const router = express.Router();
  // Account requests are tiny; refuse anything large before parsing it.
  router.use(express.json({ limit: "10kb" }));

  router.post(
    "/signup",
    signupLimiter,
    handle(async (req, res) => {
      const input = stringFields(req.body, ["email", "password", "displayName"]);
      const fields = signupProblems(input);
      if (Object.keys(fields).length > 0)
        throw new ApiFailure(400, "invalid-input", "Some details need fixing.", fields);
      const passwordHash = await hashPassword(input.password);
      let user: User;
      try {
        [user] = await db
          .insert(users)
          .values({ email: normalizeEmail(input.email), displayName: input.displayName.trim(), passwordHash })
          .returning();
      } catch (error) {
        // Checked by the database's unique index, so two sign-ups at once cannot both get through.
        if (brokenConstraint(error) === "users_email_lower_key")
          throw new ApiFailure(409, "email-taken", "An account with this email already exists.", {
            email: "An account with this email already exists. Sign in instead?",
          });
        throw error;
      }
      await signedIn(res, user!, await startSession(user!.id), 201);
    }),
  );

  router.post(
    "/login",
    loginLimiter,
    handle(async (req, res) => {
      const { email, password } = stringFields(req.body, ["email", "password"]);
      const wrong = new ApiFailure(401, "wrong-credentials", "That email and password don't match an account.");
      if (emailProblem(email) || !password) throw wrong;
      const user = await findByEmail(normalizeEmail(email));
      if (!user?.passwordHash) {
        await burnPasswordCheck(password);
        throw wrong;
      }
      const { ok, needsRehash } = await verifyPassword(password, user.passwordHash);
      if (!ok) throw wrong;
      if (needsRehash)
        await db
          .update(users)
          .set({ passwordHash: await hashPassword(password) })
          .where(eq(users.id, user.id));
      await signedIn(res, user, await startSession(user.id));
    }),
  );

  router.post(
    "/refresh",
    handle(async (req, res) => {
      const token: unknown = req.cookies?.[REFRESH_COOKIE];
      if (typeof token !== "string" || !token) throw notSignedIn();
      const result = await rotateSession(token);
      if (!result.ok) {
        clearCookie(res);
        throw notSignedIn();
      }
      const user = await findById(result.userId);
      if (!user) {
        clearCookie(res);
        throw notSignedIn();
      }
      await signedIn(res, user, result.token);
    }),
  );

  router.post(
    "/logout",
    handle(async (req, res) => {
      const token: unknown = req.cookies?.[REFRESH_COOKIE];
      if (typeof token === "string" && token) await endSession(token);
      clearCookie(res);
      res.status(204).end();
    }),
  );

  router.get(
    "/me",
    requireUser,
    handle(async (_req, res) => {
      const user = await findById(res.locals.userId as string);
      if (!user) throw notSignedIn();
      res.json({ user: publicUser(user) });
    }),
  );

  return router;
}
