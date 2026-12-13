// Access tokens and join tokens (signed JWTs, checked without a database lookup), and refresh tokens
// (random strings, checked against the database and used once).

import { createHash, randomBytes } from "node:crypto";
import { errors, jwtVerify, SignJWT, type JWTPayload } from "jose";
import { isRoomId, type RoomId } from "@together/shared";

import { config } from "../config.js";

const ISSUER = "together";
// Both kinds are signed with the same key, so each has its own audience: an access token is refused
// where a join token is expected, and the other way round.
const ACCESS_AUDIENCE = "together";
const JOIN_AUDIENCE = "together:join";
const key = new TextEncoder().encode(config.auth.jwtSecret);

const sign = (claims: JWTPayload, audience: string, ttlSeconds: number) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(key);

/** The token's claims if it is signed by us, for this audience, and unexpired; otherwise null. */
async function verify(token: string, audience: string): Promise<JWTPayload | null> {
  try {
    const { payload } = await jwtVerify(token, key, { issuer: ISSUER, audience, algorithms: ["HS256"] });
    return payload;
  } catch (error) {
    if (error instanceof errors.JOSEError) return null;
    throw error;
  }
}

export async function signAccessToken(userId: string): Promise<string> {
  return sign({ sub: userId }, ACCESS_AUDIENCE, config.auth.accessTokenTtlSeconds);
}

/** The user ID in a valid, unexpired access token, or null. */
export async function verifyAccessToken(token: string): Promise<string | null> {
  const payload = await verify(token, ACCESS_AUDIENCE);
  return typeof payload?.sub === "string" ? payload.sub : null;
}

/** What a join token lets someone do: enter one room, under this name. */
export type JoinClaims = {
  roomId: RoomId;
  name: string;
  /** The account they joined with, or null for a guest. */
  userId: string | null;
  /**
   * The account created this meeting, as the database says; it becomes the host (see roles.ts). Only
   * ever true with an account: a guest who started a meeting cannot be recognised later.
   */
  creator: boolean;
};

export async function signJoinToken({ roomId, name, userId, creator }: JoinClaims): Promise<string> {
  return sign(
    { room: roomId, name, ...(userId && { sub: userId, ...(creator && { creator: true }) }) },
    JOIN_AUDIENCE,
    config.meetings.joinTokenTtlSeconds,
  );
}

/** The claims of a valid, unexpired join token, or null. */
export async function verifyJoinToken(token: unknown): Promise<JoinClaims | null> {
  if (typeof token !== "string" || !token || token.length > 2048) return null;
  const payload = await verify(token, JOIN_AUDIENCE);
  if (!payload || !isRoomId(payload.room) || typeof payload.name !== "string" || !payload.name) return null;
  const userId = typeof payload.sub === "string" ? payload.sub : null;
  return { roomId: payload.room, name: payload.name, userId, creator: userId !== null && payload.creator === true };
}

/** 256 random bits; only its hash is stored. */
export function newRefreshToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Refresh tokens are random and long, so a fast hash is enough (no salt or slow hash needed). */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}
