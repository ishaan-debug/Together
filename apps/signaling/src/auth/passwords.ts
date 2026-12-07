// Password hashing with scrypt, built into Node (no native module to compile).
//
// Stored as "scrypt$N$r$p$salt$hash" (salt and hash in base64url), so the cost can be raised later:
// verifyPassword reports when a hash uses older settings, and login then stores a fresh one.

import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

// OWASP's recommended minimum for scrypt: N=2^17, r=8, p=1 (about 128 MB and ~0.1–0.3 s per hash).
const COST = { N: 2 ** 17, r: 8, p: 1 } as const;
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;

function derive(password: string, salt: Buffer, cost: { N: number; r: number; p: number }) {
  // scrypt needs 128 * N * r bytes; allow a little more than that.
  const options: ScryptOptions = { ...cost, maxmem: 256 * cost.N * cost.r };
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, KEY_LENGTH, options, (error, key) =>
      error ? reject(error) : resolve(key),
    ),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await derive(password, salt, COST);
  return ["scrypt", COST.N, COST.r, COST.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

/** `needsRehash`: the password is right but was hashed with older settings. */
export async function verifyPassword(password: string, stored: string): Promise<{ ok: boolean; needsRehash: boolean }> {
  const [scheme, n, r, p, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return { ok: false, needsRehash: false };
  const cost = { N: Number(n), r: Number(r), p: Number(p) };
  const expected = Buffer.from(hash, "base64url");
  const actual = await derive(password, Buffer.from(salt, "base64url"), cost);
  const ok = actual.length === expected.length && timingSafeEqual(actual, expected);
  const outdated = cost.N !== COST.N || cost.r !== COST.r || cost.p !== COST.p;
  return { ok, needsRehash: ok && outdated };
}

// Logging in with an unknown email still costs one hash, so response times do not reveal which
// email addresses have accounts.
let dummyHash: Promise<string> | undefined;
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
  await verifyPassword(password, await dummyHash);
}
