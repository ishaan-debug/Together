// Sign-in sessions, kept as chains ("families") of single-use refresh tokens.

import { randomUUID } from "node:crypto";
import { and, eq, isNull, lt, or } from "drizzle-orm";

import { config } from "../config.js";
import { db } from "../db/index.js";
import { refreshTokens } from "../db/schema.js";
import { hashToken, newRefreshToken } from "./tokens.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const expiry = () => new Date(Date.now() + config.auth.refreshTokenTtlSeconds * 1000);

async function insertToken(tx: Tx | typeof db, userId: string, familyId: string): Promise<string> {
  const token = newRefreshToken();
  await tx.insert(refreshTokens).values({ userId, familyId, tokenHash: hashToken(token), expiresAt: expiry() });
  return token;
}

/** Starts a new sign-in; returns its first refresh token. */
export function startSession(userId: string): Promise<string> {
  return insertToken(db, userId, randomUUID());
}

export type RotateResult =
  | { ok: true; userId: string; token: string }
  /** "reused": a token that was already exchanged came back, so its whole sign-in has been ended. */
  | { ok: false; reason: "unknown" | "expired" | "revoked" | "reused" };

/** Exchanges a refresh token for the next one in its family. Each token works once. */
export function rotateSession(token: string): Promise<RotateResult> {
  return db.transaction(async (tx) => {
    // The row lock makes two refreshes with the same token run one after the other, so only the
    // first can succeed and the second is seen as reuse.
    const [row] = await tx
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, hashToken(token)))
      .for("update");
    if (!row) return { ok: false, reason: "unknown" };
    if (row.revokedAt) return { ok: false, reason: "revoked" };
    if (row.usedAt) {
      await revokeFamilyIn(tx, row.familyId);
      console.warn(`Refresh token reused; ended sign-in ${row.familyId} of user ${row.userId}`);
      return { ok: false, reason: "reused" };
    }
    if (row.expiresAt <= new Date()) return { ok: false, reason: "expired" };
    await tx.update(refreshTokens).set({ usedAt: new Date() }).where(eq(refreshTokens.id, row.id));
    return { ok: true, userId: row.userId, token: await insertToken(tx, row.userId, row.familyId) };
  });
}

/** Signs out the sign-in this token belongs to (on every tab and device that shares it). */
export async function endSession(token: string): Promise<void> {
  const [row] = await db
    .select({ familyId: refreshTokens.familyId })
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, hashToken(token)));
  if (row) await revokeFamilyIn(db, row.familyId);
}

async function revokeFamilyIn(tx: Tx | typeof db, familyId: string) {
  await tx
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)));
}

/**
 * Deletes tokens that can no longer be used. Used tokens are kept until they expire, so reuse
 * of an old token is still recognised; a day's margin keeps recent history for investigating.
 */
export async function deleteExpiredSessions(): Promise<number> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const deleted = await db
    .delete(refreshTokens)
    .where(or(lt(refreshTokens.expiresAt, cutoff), lt(refreshTokens.revokedAt, cutoff)))
    .returning({ id: refreshTokens.id });
  return deleted.length;
}
