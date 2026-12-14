// The meetings API between apps/web and apps/signaling (types only).
//
//   POST /meetings             → 201 MeetingResponse: a new meeting, with a code the server picked
//   GET  /meetings/:code       → 200 MeetingResponse, or 404 if no such meeting
//   POST /meetings/:code/join  → 200 JoinTicket: a short-lived token to send with joinRoom
//
// All three work without an account. With `Authorization: Bearer <access token>`, a new meeting
// records its creator and a join token carries the account's name.

import type { RoomId } from "./index.js";

export type MeetingInfo = {
  code: RoomId;
  /** ISO 8601. */
  createdAt: string;
};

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
