// Pieces shared by every HTTP route: errors as ApiError JSON, async handlers, and who is calling.

import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ApiError, ApiErrorCode } from "@together/shared";

import { verifyAccessToken } from "./auth/tokens.js";

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly fields?: ApiError["fields"],
  ) {
    super(message);
  }
}

export const notSignedIn = () => new ApiFailure(401, "not-signed-in", "You are not signed in.");

/** Express 4 does not catch errors from async handlers; this passes them to the error handler. */
export const handle =
  (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => {
    fn(req, res).catch(next);
  };

/** The response of a rate limiter that ran out. */
export const limited = (message: string) => (_req: Request, _res: Response, next: NextFunction) =>
  next(new ApiFailure(429, "too-many-attempts", message));

/** The database constraint an insert or update broke, if any (Drizzle wraps the driver's error). */
export function brokenConstraint(error: unknown): string | undefined {
  const e = error as { constraint?: string; cause?: { constraint?: string } };
  return e.constraint ?? e.cause?.constraint;
}

/**
 * Reads the caller's account from `Authorization: Bearer …` into res.locals.userId: the user ID, or
 * null when there is no header. A header with an invalid or expired token is refused with 401, so the
 * web app renews its token and tries again rather than quietly acting as a guest.
 */
const readUser =
  (required: boolean): RequestHandler =>
  (req, res, next) => {
    const header = req.get("authorization");
    if (header === undefined) {
      if (required) return next(notSignedIn());
      res.locals.userId = null;
      return next();
    }
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) return next(notSignedIn());
    verifyAccessToken(token).then((userId) => {
      if (!userId) return next(notSignedIn());
      res.locals.userId = userId;
      next();
    }, next);
  };

/** For routes that need a signed-in user. */
export const requireUser = readUser(true);
/** For routes open to guests that do more for a signed-in user. */
export const optionalUser = readUser(false);

/** Turns errors into ApiError JSON. Unexpected ones are logged and reported without details. */
export function apiErrorHandler(error: unknown, _req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(error);
  let failure: ApiFailure;
  if (error instanceof ApiFailure) failure = error;
  else if ((error as { type?: string }).type === "entity.parse.failed")
    failure = new ApiFailure(400, "invalid-input", "The request could not be read.");
  else if ((error as { type?: string }).type === "entity.too.large")
    failure = new ApiFailure(413, "invalid-input", "The request is too large.");
  else {
    console.error("Request failed:", error);
    failure = new ApiFailure(500, "server-error", "Something went wrong on our side. Please try again.");
  }
  const body: ApiError = { error: failure.code, message: failure.message, fields: failure.fields };
  res.status(failure.status).json(body);
}
