// Socket.IO event contract shared by apps/signaling and apps/web.

import type { RoomId } from "./index.js";

export type SocketId = string;

/**
 * A WebRTC session description (offer or answer) with all ICE candidates included.
 * The server passes it between the two people in a room; the receiving browser validates it.
 */
export type SignalData = { type: "offer" | "answer"; sdp: string };

/** Someone in the same room. */
export type Participant = { id: SocketId; name: string };

export type JoinError = "invalid-room" | "room-full";

/** The server's reply to joinRoom. On success, `peers` lists everyone already in the room. */
export type JoinResult = { ok: true; peers: Participant[] } | { ok: false; error: JoinError };

export interface ServerToClientEvents {
  /** Someone joined your room. They will send you an offer. */
  peerJoined: (participant: Participant) => void;
  /** Someone left your room, or lost their connection. */
  peerLeft: (payload: { id: SocketId }) => void;
  /** An offer or answer from someone in your room. */
  signal: (payload: { from: SocketId; data: SignalData }) => void;
}

export interface ClientToServerEvents {
  /**
   * Join a room, leaving any other room first. Repeating it for the room you are already in is
   * harmless: you get the same peers back and nobody is told twice.
   */
  joinRoom: (payload: { roomId: RoomId; name: string }, ack: (result: JoinResult) => void) => void;
  /** Leave your room. Harmless if you are not in one. */
  leaveRoom: () => void;
  /** Send an offer or answer to someone in your room; anything else is dropped. */
  signal: (payload: { to: SocketId; data: SignalData }) => void;
}
