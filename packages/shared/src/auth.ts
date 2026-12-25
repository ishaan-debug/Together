// The account API between apps/web and apps/signaling (types only; the rules are in index.ts).

import type { Schedule } from "./meetings.js";

/** The signed-in person, as the web app sees them. */
export type AuthUser = {
  id: string;
  email: string;
  displayName: string;
};

export type SignupRequest = { email: string; password: string; displayName: string };
export type LoginRequest = { email: string; password: string };

/**
 * Answer to sign-up, login and refresh. The access token goes in `Authorization: Bearer …` and is
 * kept only in memory; the refresh token travels separately, in an httpOnly cookie.
 */
export type AuthResponse = {
  user: AuthUser;
  accessToken: string;
  /** Seconds until the access token expires. */
  expiresIn: number;
};

/** Why an API request failed, for every route on the server (accounts and meetings). */
export type ApiErrorCode =
  | "invalid-input"
  | "email-taken"
  | "wrong-credentials"
  | "not-signed-in"
  | "too-many-attempts"
  | "meeting-not-found"
  | "not-your-meeting"
  | "unavailable"
  | "server-error";

/** Every failed request answers with this. `fields` says which form field is wrong, and why. */
export type ApiError = {
  error: ApiErrorCode;
  message: string;
  fields?: Partial<Record<keyof SignupRequest | keyof Schedule | "title", string>>;
};
