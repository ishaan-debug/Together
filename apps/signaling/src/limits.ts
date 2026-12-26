// Limits on how often something can be sent.
//
// Chat messages and reactions are limited per person (chat.ts, rooms.ts): the times are kept on their
// member, so reconnecting does not reset them. Every other signaling event is limited per connection
// (EVENT_LIMITS, applied by limitEvents), and new connections per network address (allowConnection),
// so starting over on a new connection does not escape the limits for long.
//
// A legitimate page stays well inside every limit; they are there to stop scripts and runaway loops.
// Nothing that stops sending media or ends a call is ever refused: leaving, turning a microphone or
// camera off, stopping a screen share, and lowering your hand always go through.

import type { ClientToServerEvents, MediaState } from "@together/shared";

import { config } from "./config.js";

/** When someone did something recently, oldest first. */
export type RecentTimes = number[];

/**
 * Allows at most `limit` events in any `windowMs`: if this one fits, records it and returns true;
 * otherwise returns false and records nothing, so refused attempts never count.
 */
export function allowEvent(times: RecentTimes, limit: number, windowMs: number, now = Date.now()): boolean {
  const recent = times.filter((t) => now - t < windowMs);
  times.splice(0, times.length, ...recent);
  if (recent.length >= limit) return false;
  times.push(now);
  return true;
}

export type EventLimit = { burst: number; windowMs: number };

const per = (burst: number, seconds: number): EventLimit => ({ burst, windowMs: seconds * 1000 });

/**
 * How many of each event one connection may send in any window, or null for events limited elsewhere
 * or never refused. Typed over every event, so a new event cannot be added without a limit here.
 */
export const EVENT_LIMITS: Record<keyof ClientToServerEvents, EventLimit | null> = {
  // Checking a join token and making a room's media router are the most expensive things a page asks.
  joinRoom: per(10, 60),
  // Never refused: leaving stops your camera and microphone going to the others.
  leaveRoom: null,
  // Turning something off is never refused (see neverRefused).
  updateMedia: per(20, 10),
  // Limited per person, in chat.ts (CHAT_BURST) and rooms.ts (REACTION_BURST).
  sendChat: null,
  react: null,
  // Sharing a file is also a chat message, so the chat limit applies to shareFile too.
  requestUpload: per(10, 60),
  shareFile: per(10, 60),
  // Each download asks for a link; someone catching up may fetch several at once.
  fileLink: per(30, 60),
  // The notes pad sends at most every half second or so while someone types.
  editNotes: per(30, 10),
  // Starting and stopping a recording: a host clicking on and off, not a stream.
  startRecording: per(5, 60),
  stopRecording: per(5, 60),
  // Lowering your hand is never refused.
  raiseHand: per(10, 10),
  // A host may act on everyone in a full meeting, or let in a long waiting list, in a short time.
  muteParticipant: per(30, 10),
  lowerHand: per(30, 10),
  removeParticipant: per(30, 10),
  stopShare: per(30, 10),
  admitParticipant: per(30, 10),
  denyParticipant: per(30, 10),
  setRole: per(10, 10),
  lockRoom: per(10, 10),
  setWaitingRoom: per(10, 10),
  // Each join makes two transports and two producers; a reconnect does it again.
  createTransport: per(30, 60),
  connectTransport: per(30, 60),
  // Sharing a screen produces one or two more each time it starts.
  produce: per(30, 60),
  // Stopping is never refused (see neverRefused); this only counts it.
  closeProducer: per(30, 60),
  // Joining a full meeting receives everyone's microphone and camera at once, and resumes each.
  consume: per(4 * config.maxRoomSize, 10),
  resumeConsumer: per(4 * config.maxRoomSize, 10),
  // A page asks again for every camera when its tiles change size, or audio only is switched.
  setConsumerLayer: per(4 * config.maxRoomSize, 10),
  // While a connection is broken the page asks every 5 seconds in each direction.
  restartIce: per(20, 60),
};

/** A connection refused this many times in REFUSAL_WINDOW_MS is not a page: it is disconnected. */
export const REFUSAL_LIMIT = 50;
export const REFUSAL_WINDOW_MS = 10_000;

/** Requests that stop something are never refused, whatever the rate. */
export function neverRefused(event: string, payload: unknown, current: MediaState | undefined): boolean {
  if (event === "leaveRoom" || event === "closeProducer") return true;
  if (event === "raiseHand") return (payload as { raised?: unknown } | null)?.raised === false;
  if (event === "updateMedia") {
    const next = payload as Partial<MediaState> | null;
    // Only a change that turns the microphone or camera on can be refused.
    return !(next?.audio === true && current?.audio === false) && !(next?.video === true && current?.video === false);
  }
  return false;
}

/** New connections from each network address in the last minute. */
const connections = new Map<string, RecentTimes>();
const CONNECTION_WINDOW_MS = 60_000;

/** Whether one more connection from this address fits in MAX_CONNECTIONS_PER_MINUTE. */
export function allowConnection(address: string, now = Date.now()): boolean {
  const times = connections.get(address) ?? [];
  connections.set(address, times);
  return allowEvent(times, config.maxConnectionsPerMinute, CONNECTION_WINDOW_MS, now);
}

// Forget addresses that have not connected for a minute, so the map does not grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [address, times] of connections)
    if (times.every((t) => now - t >= CONNECTION_WINDOW_MS)) connections.delete(address);
}, CONNECTION_WINDOW_MS).unref();
