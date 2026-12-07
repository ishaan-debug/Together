// Socket.IO event contract shared by apps/signaling and apps/web.

import type { RoomId } from "./index.js";

/**
 * Someone's identity in a room, made by the server. Unlike a socket ID it survives a reconnect: a
 * client that comes back within the grace period gets the same one (see JoinResult.resume).
 */
export type ParticipantId = string;

/**
 * A WebRTC session description (offer or answer) with all ICE candidates included.
 * The server passes it between the two people in a room; the receiving browser validates it.
 */
export type SignalData = { type: "offer" | "answer"; sdp: string };

/** Whether someone's microphone and camera are on. Sent by their browser; shown to everyone else. */
export type MediaState = { audio: boolean; video: boolean };

/**
 * Someone in a room, as the server sees them. The name comes from their join token: the account's
 * name when signed in, otherwise "Guest".
 */
export type Participant = {
  id: ParticipantId;
  name: string;
  /** True when they joined without an account. */
  guest: boolean;
  /** "reconnecting" while their connection to the server is down and their place is kept for them. */
  connection: "connected" | "reconnecting";
} & MediaState;

/**
 * "invalid-room": not a meeting code. "room-full": no place left. "invalid-token": the join token is
 * missing, forged, expired, or for another room; get a new one from POST /meetings/:code/join.
 */
export type JoinError = "invalid-room" | "room-full" | "invalid-token";

/** "left": they hung up or closed the meeting page. "disconnected": their connection to the server dropped. */
export type LeaveReason = "left" | "disconnected";

/** A STUN or TURN server, in the shape the browser's RTCPeerConnection expects. */
export type IceServer = { urls: string | string[]; username?: string; credential?: string };

/**
 * How the browser should connect media. TURN credentials in it are made for this connection and
 * expire, so it is sent with every successful join rather than built into the web app.
 */
export type RtcConfig = {
  iceServers: IceServer[];
  /** "relay" sends everything through TURN, e.g. to test the relay or hide users' IP addresses. */
  iceTransportPolicy: "all" | "relay";
};

/**
 * The server's reply to joinRoom. On success, `self` is you as the others see you, `peers` lists
 * everyone else in the room (including anyone whose place is kept while they reconnect), `rtc` says
 * how to connect to them, and `resume` is a private token: sending it with the next joinRoom after a
 * lost connection keeps your place and identity in the room.
 */
export type JoinResult =
  | { ok: true; self: Participant; peers: Participant[]; rtc: RtcConfig; resume: string }
  | { ok: false; error: JoinError };

/**
 * One offer or answer for one call. `session` names the call: a new session is a new connection,
 * while another offer in the same session repairs the existing one (an ICE restart).
 */
export type SignalMessage = { data: SignalData; session: string };

export interface ServerToClientEvents {
  /** Someone joined your room. They will send you an offer. */
  peerJoined: (participant: Participant) => void;
  /** Someone left your room, or lost their connection for longer than the grace period. */
  peerLeft: (payload: { id: ParticipantId; reason: LeaveReason }) => void;
  /** Someone in your room changed: they muted, turned their camera off, or started or stopped reconnecting. */
  participantUpdated: (participant: Participant) => void;
  /** An offer or answer from someone in your room. */
  signal: (payload: SignalMessage & { from: ParticipantId }) => void;
}

export interface ClientToServerEvents {
  /**
   * Join a room, leaving any other room first. `token` is a join token for this room, from
   * POST /meetings/:code/join; it also sets the name the others see. `media` is your microphone and
   * camera state. Repeating it for the room you are already in is harmless: you get the same peers
   * back and nobody is told twice.
   */
  joinRoom: (
    payload: { roomId: RoomId; token: string; resume?: string; media?: MediaState },
    ack: (result: JoinResult) => void,
  ) => void;
  /** Leave your room. Harmless if you are not in one. */
  leaveRoom: () => void;
  /** Your microphone or camera was turned on or off; the rest of the room is told. */
  updateMedia: (media: MediaState) => void;
  /** Send an offer or answer to someone in your room; anything else is dropped. */
  signal: (payload: SignalMessage & { to: ParticipantId }) => void;
}
