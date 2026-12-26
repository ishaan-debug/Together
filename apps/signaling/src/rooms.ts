// Room membership and presence.
//
// Entering a room needs a join token for it (from POST /meetings/:code/join): proof that the meeting
// exists and that the server let this person in, under the name in the token. Every later event from
// the connection (media requests and updates, chat, reactions, raised hands, leaving) acts only within the room its token
// admitted it to.
//
// People in a room are tracked as members with a server-made ID, not by socket: a socket ID changes
// whenever a connection drops and comes back. A member whose socket drops keeps their place for a
// grace period, shown to the others as "reconnecting", and can reclaim it with the private resume
// token they were given when joining.
//
// Each room has one host, and may have moderators (roles.ts says who, and who may act on whom). They
// can mute people, lower hands and remove people; the host can also change roles and lock the room.
// The server checks every such request against the sender's role, whatever their page shows.
//
// Some people wait to be let in instead (roles.ts, mustWait): guests always, everyone while the host has
// the waiting room on. Someone waiting is not a member: they get nothing from the room and the room
// does not see them, apart from its host and moderators, who admit or deny them. Admitting someone makes
// them a member exactly as a join would. A waiting place belongs to a connection: if it drops, or the
// page leaves, the request goes; asking again puts them at the back. If everyone leaves the meeting,
// the people waiting are told to ask again (waitingReset), and the first back in starts it afresh.
//
// Every handler is safe to repeat: joining the room you are in (or are waiting for), or leaving when you
// are in none, changes nothing and notifies nobody.
//
// Media goes through the server (media/sfu.ts): each room has a router, made when the first person
// joins and closed when the last one leaves, and each member's transports, microphone and camera live
// on it (media/handlers.ts). A member whose connection drops keeps their media too: it does not go
// through this connection, so the call carries on while they reconnect.
//
// The host may record the meeting (media/recorder.ts); everyone in it, and everyone who joins while
// it records, is shown that it is. The server also measures each member's talk time and connection
// quality for the meeting's analytics (roadmap 3.10), saved with the history when they leave.

import { randomBytes, randomUUID } from "node:crypto";
import type { Server, Socket } from "socket.io";
import {
  canAdmit,
  isMediaState,
  isReaction,
  isRole,
  isRoomId,
  SHARE_SOURCES,
  WAITING_ROOM_LIMIT,
  type ChatReply,
  type RecordingReply,
  type FileLinkReply,
  type NotesReply,
  type ShareFileReply,
  type UploadReply,
  type JoinSuccess,
  type WaitingPerson,
  type ModerationError,
  type ModerationReply,
  type Role,
  type SelfChange,
  type RaiseHandReply,
  type ReactionReply,
  type ClientToServerEvents,
  type JoinResult,
  type LeaveReason,
  type MediaState,
  type MediasoupObject,
  type NetworkQuality,
  type Participant,
  type ParticipantId,
  type RoomId,
  type ServerToClientEvents,
} from "@together/shared";

import { verifyJoinToken, type JoinClaims } from "./auth/tokens.js";
import { chatHistory, forgetChat, postChat } from "./chat.js";
import { confirmUpload, fileSharing, forgetUploads, linkFor, requestUpload } from "./files.js";
import { editNotes, forgetNotes, notesOf } from "./notes.js";
import { holdMeeting, releaseMeeting, type ServerLoad } from "./cluster.js";
import { attended, attendeeLeft, chatSent, roomClosed, roomOpened, sessionIdOf } from "./meetings/history.js";
import {
  allowEvent,
  EVENT_LIMITS,
  neverRefused,
  REFUSAL_LIMIT,
  REFUSAL_WINDOW_MS,
  type RecentTimes,
} from "./limits.js";
import { config } from "./config.js";
import { rtcConfigFor } from "./ice.js";
import {
  closeMemberMedia,
  closeSources,
  isSharing,
  newMemberMedia,
  producersOf,
  registerMediaHandlers,
  type MemberMedia,
} from "./media/handlers.js";
import { connectionScore, qualityOf } from "./media/quality.js";
import {
  onRecordingStopped,
  recordingAvailable,
  recordingOf,
  startRecording,
  stopRecording,
  type TrackOwner,
} from "./media/recorder.js";
import { closeRouter, onActiveSpeaker, onTalking, routerFor, TALK_INTERVAL_MS, type Router } from "./media/sfu.js";
import { canModerate, mustWait, newRoomRules, nextHost, roleForNewcomer, type RoomRules } from "./roles.js";

export type Member = {
  id: ParticipantId;
  /** Private to the member's browser; proves a reconnecting socket is the same person. */
  resume: string;
  name: string;
  /** The account they joined with, or null for a guest. Never sent to other people. */
  userId: string | null;
  roomId: RoomId;
  media: MediaState;
  /** Null while their connection is down and the grace period runs. */
  socketId: string | null;
  graceTimer?: NodeJS.Timeout;
  /** The room's router, which their media goes through. */
  router: Router;
  /** Their transports, and the microphone and camera they send and receive. */
  sfu: MemberMedia;
  /** When they sent their recent chat messages, for the sending limit. */
  chatTimes: RecentTimes;
  /** When they raised their hand; null while it is down. */
  hand: number | null;
  /** When they sent their recent reactions, for the sending limit. */
  reactionTimes: RecentTimes;
  role: Role;
  /** Their account created the meeting (from the join token). */
  creator: boolean;
  /**
   * Who muted them, while they stay muted by someone else's hand. Until they turn their microphone on
   * themselves, a rejoin does not turn it back on.
   */
  mutedBy: string | null;
  /** How well their connection carries the call, as the room is told it (see watchNetworkQuality). */
  network: NetworkQuality;
  /** A different level seen at the last check, not yet announced: it must hold for two checks. */
  networkPending: NetworkQuality | null;
  /** For the analytics: how long their microphone carried speech, and what each connection check found. */
  talkMs: number;
  quality: Record<NetworkQuality, number>;
};

/** Each person may send this many reactions in any window of this length; more are refused ("too-fast"). */
export const REACTION_BURST = 10;
export const REACTION_WINDOW_MS = 5000;

/** Someone waiting to be let into a room, on one connection. */
type Waiter = {
  person: WaitingPerson;
  roomId: RoomId;
  socketId: string;
  /** From the join token they asked with, checked then; admitting them does not need a new one. */
  claims: JoinClaims;
  media: MediaState | null;
};

/** What the server remembers about each connection: the member it is, or the request it is waiting on. */
export type SocketData = { member?: Member; waiting?: Waiter };

type AppServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
export type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

/** Until a browser says otherwise, assume its microphone and camera are on (as they start). */
const MEDIA_ON: MediaState = { audio: true, video: true };

/** Members of every room, and the same members by resume token. One per server process. */
const rooms = new Map<RoomId, Map<ParticipantId, Member>>();
const byResume = new Map<string, Member>();
/** Each open room's lock and removed accounts; forgotten with the room. */
const roomRules = new Map<RoomId, RoomRules>();
/** Who is waiting to be let into each room, oldest first (a Map keeps the order they were added in). */
const waitingRooms = new Map<RoomId, Map<string, Waiter>>();

/**
 * Whether one more person would take the server past MAX_SERVER_USERS. Every member, in any room, has
 * one resume token, so byResume counts them all, including those reconnecting. `leaving`: places the
 * newcomer gives up by coming in (1 if they are moving from another room).
 */
const serverFull = (leaving = 0) => byResume.size - leaving >= config.maxServerUsers;

/** For cluster.ts: people in meetings here, and the meetings this server must keep holding. */
export const serverLoad = (): ServerLoad => ({
  users: byResume.size,
  meetings: [...new Set([...rooms.keys(), ...waitingRooms.keys()])],
});

const others = (member: Member): Member[] =>
  [...(rooms.get(member.roomId)?.values() ?? [])].filter((m) => m.id !== member.id);

const waitingIn = (roomId: RoomId): WaitingPerson[] =>
  [...(waitingRooms.get(roomId)?.values() ?? [])].map((w) => w.person);

/** The waiting list as this member may see it: all of it for the host and moderators, else nothing. */
const waitingFor = (member: Member): WaitingPerson[] => (canAdmit(member.role) ? waitingIn(member.roomId) : []);

const asParticipant = (m: Member): Participant => ({
  id: m.id,
  name: m.name,
  guest: m.userId === null,
  connection: m.socketId ? "connected" : "reconnecting",
  hand: m.hand,
  presenting: isSharing(m.sfu),
  network: m.network,
  role: m.role,
  ...m.media,
});

/** Who spoke last in a member's room, if they are still in it. */
const speakerIn = (member: Member): ParticipantId | null => {
  const id = member.router.appData.activeSpeaker;
  return id && rooms.get(member.roomId)?.has(id) ? id : null;
};

/**
 * Passes on someone's microphone only while it is on, so muting (by them or by a moderator) stops it
 * at the server, whatever their browser does. Called whenever their microphone state changes.
 */
function syncMicrophone(member: Member) {
  const mic = member.sfu.producers.get("mic");
  if (!mic || mic.closed) return;
  (member.media.audio ? mic.resume() : mic.pause()).catch((error: unknown) =>
    console.warn("Could not pause or resume a microphone:", error instanceof Error ? error.message : error),
  );
}

/** How often each person's connection is judged. A new level must hold for two checks to be announced. */
const NETWORK_CHECK_MS = 2000;

/**
 * Judges everyone's connection every NETWORK_CHECK_MS (media/quality.ts) and tells their room, them
 * included, when it changes and stays changed. Registered once at startup.
 */
export function watchNetworkQuality(io: AppServer) {
  setInterval(() => {
    for (const room of rooms.values())
      for (const member of room.values()) {
        const score = member.socketId ? connectionScore(member.sfu) : null;
        // Each check with media flowing counts towards the analytics.
        if (score !== null) member.quality[qualityOf(score)]++;
        // Nothing to judge by (no media flowing, or reconnecting): keep what the room was told.
        const level = score === null ? member.network : qualityOf(score);
        if (level === member.network) {
          member.networkPending = null;
          continue;
        }
        if (member.networkPending !== level) {
          member.networkPending = level;
          continue;
        }
        member.network = level;
        member.networkPending = null;
        const now = asParticipant(member);
        for (const m of room.values()) if (m.socketId) io.to(m.socketId).emit("participantUpdated", now);
      }
  }, NETWORK_CHECK_MS).unref();
}

/**
 * Tells everyone in a room, the speaker included, who is speaking now, and adds up everyone's talk
 * time. Registered once at startup.
 */
export function announceActiveSpeakers(io: AppServer) {
  onActiveSpeaker((roomId, id) => {
    for (const m of rooms.get(roomId)?.values() ?? []) if (m.socketId) io.to(m.socketId).emit("activeSpeaker", { id });
  });
  onTalking((roomId, ids) => {
    const room = rooms.get(roomId);
    for (const id of ids) {
      const member = room?.get(id);
      if (member) member.talkMs += TALK_INTERVAL_MS;
    }
  });
}

/** Tells a room the server stopped its recording by itself. Registered once at startup. */
export function announceRecordingStops(io: AppServer) {
  onRecordingStopped((roomId) => {
    for (const m of rooms.get(roomId)?.values() ?? [])
      if (m.socketId) io.to(m.socketId).emit("recordingChanged", { recording: null, by: null });
  });
}

const sameParticipant = (a: Participant, b: Participant) =>
  (Object.keys(a) as (keyof Participant)[]).every((key) => a[key] === b[key]);

/** Everything a member's page needs to be in the meeting: the reply to a join, or the admitted event. */
const joinSuccess = (member: Member): JoinSuccess => ({
  ok: true,
  self: asParticipant(member),
  peers: others(member).map(asParticipant),
  rtc: rtcConfigFor(config.ice, member.id),
  router: member.router.rtpCapabilities as unknown as MediasoupObject,
  producers: producersOf(others(member)),
  activeSpeaker: speakerIn(member),
  chat: chatHistory(member.roomId),
  locked: roomRules.get(member.roomId)?.locked ?? false,
  waitingRoom: roomRules.get(member.roomId)?.waitingRoom ?? false,
  waiting: waitingFor(member),
  resume: member.resume,
  notes: notesOf(member.roomId),
  files: fileSharing(),
  recording: recordingOf(member.roomId),
  canRecord: recordingAvailable(),
});

export function registerRoomHandlers(io: AppServer, socket: AppSocket) {
  // Events from one connection are handled one at a time, in the order they were sent. Joining waits
  // for the token check, and without this a "leave" sent right after a "join" could run first and
  // leave a member behind in the room.
  let queue = Promise.resolve();
  const inOrder = (task: () => void | Promise<void>) => {
    queue = queue.then(task).catch((error: unknown) => console.error("Signaling event failed:", error));
  };

  // Every event from this connection passes its rate limit first (limits.ts). A refused request is
  // answered "too-fast" if it expects an answer, and otherwise dropped; events the server does not
  // know are dropped. A connection that keeps being refused is not a page, and is disconnected.
  const eventTimes = new Map<string, RecentTimes>();
  const refusals: RecentTimes = [];
  socket.use((packet, next) => {
    // Already cut off: whatever was still on its way is dropped.
    if (socket.disconnected) return;
    const [event, payload] = packet;
    const known = Object.hasOwn(EVENT_LIMITS, event);
    const limit = known ? EVENT_LIMITS[event as keyof ClientToServerEvents] : null;
    if (known && (!limit || neverRefused(event, payload, socket.data.member?.media))) return next();
    if (limit) {
      const times = eventTimes.get(event) ?? [];
      eventTimes.set(event, times);
      if (allowEvent(times, limit.burst, limit.windowMs)) return next();
      const ack: unknown = packet[packet.length - 1];
      if (typeof ack === "function") ack({ ok: false, error: "too-fast" });
    }
    if (!allowEvent(refusals, REFUSAL_LIMIT, REFUSAL_WINDOW_MS)) {
      console.warn(`Disconnected ${socket.id}: too many refused events`);
      socket.disconnect(true);
    }
  });

  /** Tells the rest of a member's room something, at whichever sockets they are connected on. */
  const notifyRoom = (member: Member, send: (to: ReturnType<AppServer["to"]>) => void) => {
    for (const m of others(member)) if (m.socketId) send(io.to(m.socketId));
  };

  /** A member's current connection, while they have one. */
  const socketOf = (member: Member) => (member.socketId ? (io.of("/").sockets.get(member.socketId) ?? null) : null);

  /** Tells a room's host and moderators who is waiting to join it now. */
  const sendWaitingList = (roomId: RoomId) => {
    const waiting = waitingIn(roomId);
    for (const m of rooms.get(roomId)?.values() ?? [])
      if (canAdmit(m.role)) socketOf(m)?.emit("waitingList", { waiting });
  };

  /** Takes a connection out of the waiting room, if it is waiting, and tells the room's admitters. */
  const stopWaiting = (s: AppSocket) => {
    const waiter = s.data.waiting;
    if (!waiter) return;
    s.data.waiting = undefined;
    const waiting = waitingRooms.get(waiter.roomId);
    if (!waiting?.delete(waiter.person.id)) return;
    if (waiting.size === 0) waitingRooms.delete(waiter.roomId);
    sendWaitingList(waiter.roomId);
  };

  /**
   * Runs a change to a member, then tells the rest of the room if it changed what they see. Returns
   * whether it did.
   */
  const update = (member: Member, change: () => void): boolean => {
    const before = asParticipant(member);
    change();
    const after = asParticipant(member);
    if (sameParticipant(before, after)) return false;
    if (before.audio !== after.audio) syncMicrophone(member);
    // Becoming host or moderator shows who is waiting; stopping hides it.
    if (before.role !== after.role && canAdmit(before.role) !== canAdmit(after.role))
      socketOf(member)?.emit("waitingList", { waiting: waitingFor(member) });
    notifyRoom(member, (to) => to.emit("participantUpdated", after));
    return true;
  };

  /** Like update, for a change someone else (or the server) made to a member: they are told too. */
  const changeOther = (member: Member, kind: SelfChange["kind"], by: string | null, change: () => void) => {
    if (update(member, change))
      socketOf(member)?.emit("selfUpdated", { self: asParticipant(member), change: { kind, by } });
  };

  /** Removes a member for good and tells the rest of their room why. */
  const remove = (member: Member, reason: LeaveReason) => {
    const room = rooms.get(member.roomId);
    if (!room?.has(member.id)) return;
    clearTimeout(member.graceTimer);
    room.delete(member.id);
    byResume.delete(member.resume);
    // Their copies on everyone else's side close too (consumerClosed follows peerLeft).
    closeMemberMedia(member.sfu);
    attendeeLeft(member.roomId, member.id, { talkMs: member.talkMs, quality: member.quality });
    if (room.size === 0) {
      // The meeting is over: so is its recording, before its media closes.
      stopRecording(member.roomId);
      roomClosed(member.roomId);
      rooms.delete(member.roomId);
      roomRules.delete(member.roomId);
      closeRouter(member.roomId);
      forgetChat(member.roomId);
      forgetNotes(member.roomId);
      forgetUploads(member.roomId);
      // Nobody is left to let the people waiting in: they ask again, and the first back starts afresh.
      for (const waiter of waitingRooms.get(member.roomId)?.values() ?? []) {
        const theirs = io.of("/").sockets.get(waiter.socketId);
        if (theirs?.data.waiting !== waiter) continue;
        theirs.data.waiting = undefined;
        theirs.emit("waitingReset");
      }
      waitingRooms.delete(member.roomId);
      // Nobody is here or waiting: its next join may go to any server.
      releaseMeeting(member.roomId);
    }
    notifyRoom(member, (to) => to.emit("peerLeft", { id: member.id, reason }));
    // The host left for good: the role passes on (roles.ts says to whom).
    const heir = member.role === "host" ? nextHost([...room.values()]) : undefined;
    if (heir) {
      roomRules.get(member.roomId)!.hostByChoice = false;
      changeOther(heir, "role", null, () => {
        heir.role = "host";
      });
    }
  };

  /**
   * Attaches a socket (this one, or one being admitted from the waiting room) to a member, detaching
   * any socket the member had before.
   */
  const attach = (member: Member, s: AppSocket = socket) => {
    clearTimeout(member.graceTimer);
    member.graceTimer = undefined;
    if (member.socketId && member.socketId !== s.id) {
      const previous = io.of("/").sockets.get(member.socketId);
      if (previous) previous.data.member = undefined;
    }
    member.socketId = s.id;
    s.data.member = member;
  };

  /**
   * Makes a connection a new member of a room and tells the room. Used by a join, and by admitting
   * someone from the waiting room (then `s` is their connection, not this one). Nothing in here waits,
   * so the room cannot change under it.
   */
  const enter = (s: AppSocket, claims: JoinClaims, media: MediaState | null, router: Router): Member => {
    const roomId = claims.roomId;
    const current = s.data.member;
    if (current) remove(current, "left");
    if (!roomRules.has(roomId)) roomRules.set(roomId, newRoomRules());
    const inRoom = [...(rooms.get(roomId)?.values() ?? [])];
    const { role, demote } = roleForNewcomer(inRoom, claims, roomRules.get(roomId)!);
    // The creator is back and takes the host role; the stand-in host helps as a moderator.
    const formerHost = inRoom.find((m) => m === demote);
    if (formerHost)
      changeOther(formerHost, "role", null, () => {
        formerHost.role = "moderator";
      });
    const member: Member = {
      id: randomUUID(),
      resume: randomBytes(18).toString("base64url"),
      name: claims.name,
      userId: claims.userId,
      roomId,
      media: media ?? MEDIA_ON,
      socketId: null,
      router,
      sfu: newMemberMedia(),
      chatTimes: [],
      hand: null,
      reactionTimes: [],
      role,
      creator: claims.creator,
      mutedBy: null,
      network: "good",
      networkPending: null,
      talkMs: 0,
      quality: { good: 0, weak: 0, poor: 0 },
    };
    if (!rooms.has(roomId)) {
      rooms.set(roomId, new Map());
      roomOpened(roomId);
    }
    rooms.get(roomId)!.set(member.id, member);
    // Everyone who gets in is in the history, even if their call then fails to connect.
    attended(roomId, member);
    byResume.set(member.resume, member);
    attach(member, s);
    notifyRoom(member, (to) => to.emit("peerJoined", asParticipant(member)));
    return member;
  };

  const join = async (payload: Parameters<ClientToServerEvents["joinRoom"]>[0], ack: unknown) => {
    // A client that sends no callback can still join; it just gets no reply.
    const reply = (result: JoinResult) => (typeof ack === "function" ? ack(result) : undefined);
    const roomId = payload?.roomId;
    if (!isRoomId(roomId)) return reply({ ok: false, error: "invalid-room" });
    const claims: JoinClaims | null = await verifyJoinToken(payload?.token);
    if (claims?.roomId !== roomId) return reply({ ok: false, error: "invalid-token" });
    // Another server holds this meeting (it was handed elsewhere since this page got its ticket): the
    // page asks for a new ticket, which names that server.
    if (!(await holdMeeting(roomId))) return reply({ ok: false, error: "moved" });
    // The room's media router, made now if this is the first person in. Another join may close it
    // meanwhile (its room emptied as it left), so ask until the one we get is open. From here to the
    // reply nothing waits, so it stays open.
    let router = await routerFor(roomId);
    while (router.closed) router = await routerFor(roomId);
    // The connection closed while we waited; its disconnect has nothing to clean up, apart from a
    // router made for a room nobody is in.
    if (!socket.connected) {
      if (!rooms.has(roomId)) closeRouter(roomId);
      return;
    }
    const media = isMediaState(payload?.media) ? { audio: payload.media.audio, video: payload.media.video } : null;
    const welcome = (member: Member) => reply(joinSuccess(member));
    /** The name and account come from the token; the browser cannot choose them. */
    const identify = (member: Member) => {
      member.name = claims.name;
      member.userId = claims.userId;
      member.creator = claims.creator;
      // Muted by someone else: rejoining does not turn the microphone back on; only they can.
      if (media) member.media = member.mutedBy ? { ...media, audio: false } : media;
    };

    // Already in this room on this connection, or already waiting to be let in: nothing changes.
    const current = socket.data.member;
    if (current?.roomId === roomId) return welcome(current);
    if (socket.data.waiting?.roomId === roomId) return reply({ ok: "waiting" });

    // Coming back after a dropped connection: same identity, and the others just see them reconnected.
    const resume = payload?.resume;
    const returning = typeof resume === "string" && resume.length <= 64 ? byResume.get(resume) : undefined;
    if (returning?.roomId === roomId) {
      stopWaiting(socket);
      if (current) remove(current, "left");
      update(returning, () => {
        attach(returning);
        identify(returning);
      });
      // Muted while away: tell their page before it handles the join, so it does not unmute them.
      if (returning.mutedBy)
        socket.emit("selfUpdated", {
          self: asParticipant(returning),
          change: { kind: "muted", by: returning.mutedBy },
        });
      return welcome(returning);
    }

    // Removed accounts stay out, and a locked meeting lets nobody new in, apart from its creator.
    const rules = roomRules.get(roomId);
    if (rules && !claims.creator) {
      if (claims.userId && rules.removed.has(claims.userId)) return reply({ ok: false, error: "removed" });
      if (rules.locked) return reply({ ok: false, error: "locked" });
    }

    // Members whose connection is down still hold their place until their grace period ends.
    const limit = config.maxRoomSize;
    const size = rooms.get(roomId)?.size ?? 0;
    if (size >= limit) return reply({ ok: false, error: "room-full", limit });
    // The whole server is at capacity. Someone moving here from another room already holds a place.
    if (serverFull(current ? 1 : 0)) return reply({ ok: false, error: "server-full" });

    // Asking for another room (or none) replaces any request this connection was waiting on.
    stopWaiting(socket);

    if (mustWait(claims, size === 0, rules)) {
      const waiting = waitingRooms.get(roomId) ?? new Map<string, Waiter>();
      if (waiting.size >= WAITING_ROOM_LIMIT) return reply({ ok: false, error: "waiting-full" });
      // Waiting for one meeting means leaving any other.
      if (current) {
        socket.data.member = undefined;
        remove(current, "left");
      }
      const waiter: Waiter = {
        person: { id: randomUUID(), name: claims.name, guest: claims.userId === null, since: Date.now() },
        roomId,
        socketId: socket.id,
        claims,
        media,
      };
      waiting.set(waiter.person.id, waiter);
      waitingRooms.set(roomId, waiting);
      socket.data.waiting = waiter;
      sendWaitingList(roomId);
      return reply({ ok: "waiting" });
    }

    welcome(enter(socket, claims, media, router));
  };

  socket.on("joinRoom", (payload, ack) => inOrder(() => join(payload, ack)));

  socket.on("leaveRoom", () =>
    inOrder(() => {
      stopWaiting(socket);
      const { member } = socket.data;
      if (!member) return;
      socket.data.member = undefined;
      remove(member, "left");
    }),
  );

  socket.on("updateMedia", (media) =>
    inOrder(() => {
      const { member } = socket.data;
      if (!member || !isMediaState(media)) return;
      update(member, () => {
        member.media = { audio: media.audio, video: media.video };
        // Turning the microphone back on themselves ends a mute by someone else.
        if (media.audio) member.mutedBy = null;
      });
    }),
  );

  // Chat goes to everyone in the room, the sender included, so everyone sees the same order. Members
  // who are reconnecting miss it live and get it with the room's history when they rejoin.
  socket.on("sendChat", (payload, ack) =>
    inOrder(() => {
      const reply = (result: ChatReply) => (typeof ack === "function" ? ack(result) : undefined);
      const { member } = socket.data;
      if (!member) return reply({ ok: false, error: "not-in-room" });
      const result = postChat(member.roomId, member, payload);
      if (typeof result === "string") return reply({ ok: false, error: result });
      chatSent(member.roomId, result, member.userId);
      for (const m of rooms.get(member.roomId)?.values() ?? [])
        if (m.socketId) io.to(m.socketId).emit("chatMessage", result);
      reply({ ok: true, message: result });
    }),
  );

  // Files (files.ts). These wait for the database and the storage, so they are not queued with this
  // connection's other events (a slow storage would hold up muting); each checks membership again
  // before acting.
  socket.on("requestUpload", async (payload, ack) => {
    const reply = (result: UploadReply) => (typeof ack === "function" ? ack(result) : undefined);
    const { member } = socket.data;
    if (!member) return reply({ ok: false, error: "not-in-room" });
    const result = await requestUpload(member, payload);
    if (typeof result === "string") return reply({ ok: false, error: result });
    reply({ ok: true, fileId: result.fileId, form: result.form });
  });

  socket.on("shareFile", async (payload, ack) => {
    const reply = (result: ShareFileReply) => (typeof ack === "function" ? ack(result) : undefined);
    const { member } = socket.data;
    if (!member) return reply({ ok: false, error: "not-in-room" });
    const file = await confirmUpload(member, payload);
    if (typeof file === "string") return reply({ ok: false, error: file });
    // Still in the same meeting after the checks?
    if (socket.data.member !== member || !rooms.get(member.roomId)?.has(member.id))
      return reply({ ok: false, error: "not-in-room" });
    const text = (payload as { text?: unknown } | null)?.text;
    const result = postChat(member.roomId, member, { text }, Date.now(), file);
    if (typeof result === "string") return reply({ ok: false, error: result });
    chatSent(member.roomId, result, member.userId);
    for (const m of rooms.get(member.roomId)?.values() ?? [])
      if (m.socketId) io.to(m.socketId).emit("chatMessage", result);
    reply({ ok: true, message: result });
  });

  socket.on("fileLink", async (payload, ack) => {
    const reply = (result: FileLinkReply) => (typeof ack === "function" ? ack(result) : undefined);
    const { member } = socket.data;
    if (!member) return reply({ ok: false, error: "not-in-room" });
    const url = await linkFor(member.roomId, payload);
    if (url === "invalid" || url === "not-found" || url === "unavailable") return reply({ ok: false, error: url });
    reply({ ok: true, url });
  });

  // Notes (notes.ts): everyone else in the room gets the new text; the editor gets the version.
  socket.on("editNotes", (payload, ack) =>
    inOrder(() => {
      const reply = (result: NotesReply) => (typeof ack === "function" ? ack(result) : undefined);
      const { member } = socket.data;
      if (!member) return reply({ ok: false, error: "not-in-room" });
      const { reply: result, changed } = editNotes(member.roomId, payload);
      if (changed) notifyRoom(member, (to) => to.emit("notesUpdated", { ...changed, by: member.name }));
      reply(result);
    }),
  );

  // Recording (media/recorder.ts): only the host starts and stops it, and everyone in the room is told.
  const tellRecording = (member: Member) => {
    const recording = recordingOf(member.roomId);
    for (const m of rooms.get(member.roomId)?.values() ?? [])
      socketOf(m)?.emit("recordingChanged", { recording, by: member.name });
  };

  socket.on("startRecording", (_payload, ack) =>
    inOrder(async () => {
      const reply = (result: RecordingReply) => (typeof ack === "function" ? ack(result) : undefined);
      const { member } = socket.data;
      if (!member) return reply({ ok: false, error: "not-in-room" });
      if (member.role !== "host") return reply({ ok: false, error: "not-allowed" });
      const roomId = member.roomId;
      // Whatever is being sent when it starts, by everyone in the room then.
      const sending = () =>
        [...(rooms.get(roomId)?.values() ?? [])].flatMap((m) =>
          [...m.sfu.producers].map(([source, producer]) => {
            const owner: TrackOwner = { participantId: m.id, name: m.name, source };
            return { producer, owner };
          }),
        );
      const result = await startRecording(roomId, member.router, await sessionIdOf(roomId), member.name, sending);
      if (result !== "started") return reply({ ok: false, error: result });
      tellRecording(member);
      reply({ ok: true });
    }),
  );

  socket.on("stopRecording", (_payload, ack) =>
    inOrder(() => {
      const reply = (result: RecordingReply) => (typeof ack === "function" ? ack(result) : undefined);
      const { member } = socket.data;
      if (!member) return reply({ ok: false, error: "not-in-room" });
      if (member.role !== "host") return reply({ ok: false, error: "not-allowed" });
      if (!stopRecording(member.roomId)) return reply({ ok: false, error: "already" });
      tellRecording(member);
      reply({ ok: true });
    }),
  );

  // A raised hand is part of someone's presence: the others see it through participantUpdated, and it
  // stays up through a reconnect. Raising it again while it is up keeps its place in the order.
  socket.on("raiseHand", (payload, ack) =>
    inOrder(() => {
      const reply = (result: RaiseHandReply) => (typeof ack === "function" ? ack(result) : undefined);
      const { member } = socket.data;
      if (!member) return reply({ ok: false, error: "not-in-room" });
      const raised = (payload as { raised?: unknown } | null)?.raised;
      if (typeof raised !== "boolean") return reply({ ok: false, error: "invalid" });
      update(member, () => {
        if (raised !== (member.hand !== null)) member.hand = raised ? Date.now() : null;
      });
      reply({ ok: true, self: asParticipant(member) });
    }),
  );

  // Reactions are passed on to the whole room, the sender included, and not kept.
  socket.on("react", (payload, ack) =>
    inOrder(() => {
      const reply = (result: ReactionReply) => (typeof ack === "function" ? ack(result) : undefined);
      const { member } = socket.data;
      if (!member) return reply({ ok: false, error: "not-in-room" });
      const emoji = (payload as { emoji?: unknown } | null)?.emoji;
      if (!isReaction(emoji)) return reply({ ok: false, error: "invalid" });
      if (!allowEvent(member.reactionTimes, REACTION_BURST, REACTION_WINDOW_MS))
        return reply({ ok: false, error: "too-fast" });
      const reaction = { id: randomUUID(), from: member.id, emoji };
      for (const m of rooms.get(member.roomId)?.values() ?? [])
        if (m.socketId) io.to(m.socketId).emit("reaction", reaction);
      reply({ ok: true });
    }),
  );

  // --- Moderation. Each request names someone in the sender's room; roles.ts decides who may.

  /** Runs a moderation request for this connection's member, in order, and replies to it. */
  const moderation =
    <P>(work: (member: Member, payload: Partial<P>) => ModerationError | void) =>
    (payload: P, ack: unknown) =>
      inOrder(() => {
        const reply = (result: ModerationReply) => (typeof ack === "function" ? ack(result) : undefined);
        const { member } = socket.data;
        if (!member) return reply({ ok: false, error: "not-in-room" });
        const error = work(member, (payload ?? {}) as Partial<P>);
        reply(error ? { ok: false, error } : { ok: true, self: asParticipant(member) });
      });

  /** The member a request names, if they are in the sender's room (never another room's). */
  const target = (member: Member, id: unknown): Member | ModerationError => {
    if (typeof id !== "string") return "invalid";
    return rooms.get(member.roomId)?.get(id) ?? "not-found";
  };

  /** Someone the sender may mute, lower the hand of, or remove. */
  const moderatable = (member: Member, id: unknown): Member | ModerationError => {
    const other = target(member, id);
    if (typeof other === "string") return other;
    return canModerate(member, other) ? other : "not-allowed";
  };

  socket.on(
    "muteParticipant",
    moderation<{ id: ParticipantId }>((member, { id }) => {
      const other = moderatable(member, id);
      if (typeof other === "string") return other;
      if (!other.media.audio) return;
      changeOther(other, "muted", member.name, () => {
        other.media = { ...other.media, audio: false };
        other.mutedBy = member.name;
      });
    }),
  );

  socket.on(
    "lowerHand",
    moderation<{ id: ParticipantId }>((member, { id }) => {
      const other = moderatable(member, id);
      if (typeof other === "string") return other;
      changeOther(other, "hand-lowered", member.name, () => {
        other.hand = null;
      });
    }),
  );

  socket.on(
    "stopShare",
    moderation<{ id: ParticipantId }>((member, { id }) => {
      const other = moderatable(member, id);
      if (typeof other === "string") return other;
      if (!isSharing(other.sfu)) return;
      changeOther(other, "share-stopped", member.name, () => closeSources(other.sfu, SHARE_SOURCES));
    }),
  );

  socket.on(
    "removeParticipant",
    moderation<{ id: ParticipantId }>((member, { id }) => {
      const other = moderatable(member, id);
      if (typeof other === "string") return other;
      // An account stays out while the meeting is open. A guest cannot be recognised when they come
      // back (a new tab is a new guest), so locking the meeting is what keeps them out.
      if (other.userId && !other.creator) roomRules.get(member.roomId)?.removed.add(other.userId);
      const theirs = socketOf(other);
      if (theirs) {
        theirs.data.member = undefined;
        theirs.emit("removed", { by: member.name });
      }
      remove(other, "removed");
    }),
  );

  socket.on(
    "setRole",
    moderation<{ id: ParticipantId; role: Role }>((member, { id, role }) => {
      if (!isRole(role)) return "invalid";
      const other = target(member, id);
      if (typeof other === "string") return other;
      if (member.role !== "host" || other === member) return "not-allowed";
      if (role === "host") {
        // Handing over: the chosen host keeps it even if the creator comes back.
        roomRules.get(member.roomId)!.hostByChoice = true;
        update(member, () => {
          member.role = "moderator";
        });
      }
      changeOther(other, "role", member.name, () => {
        other.role = role;
      });
    }),
  );

  socket.on(
    "lockRoom",
    moderation<{ locked: boolean }>((member, { locked }) => {
      if (typeof locked !== "boolean") return "invalid";
      if (member.role !== "host") return "not-allowed";
      const rules = roomRules.get(member.roomId)!;
      if (rules.locked === locked) return;
      rules.locked = locked;
      for (const m of rooms.get(member.roomId)?.values() ?? [])
        socketOf(m)?.emit("roomLocked", { locked, by: member.name });
    }),
  );

  // --- Waiting room. The host decides whether everyone waits; the host and moderators let people in.

  socket.on(
    "setWaitingRoom",
    moderation<{ on: boolean }>((member, { on }) => {
      if (typeof on !== "boolean") return "invalid";
      if (member.role !== "host") return "not-allowed";
      const rules = roomRules.get(member.roomId)!;
      // Turning it off lets nobody in by itself: whoever is waiting still needs an answer.
      if (rules.waitingRoom === on) return;
      rules.waitingRoom = on;
      for (const m of rooms.get(member.roomId)?.values() ?? [])
        socketOf(m)?.emit("waitingRoomChanged", { on, by: member.name });
    }),
  );

  /**
   * The person a request names, if they are waiting for the sender's room (never another room's), with
   * the connection they wait on. One whose connection has gone is dropped from the list.
   */
  const waiterFor = (member: Member, id: unknown): { waiter: Waiter; s: AppSocket } | ModerationError => {
    if (typeof id !== "string") return "invalid";
    if (!canAdmit(member.role)) return "not-allowed";
    const waiter = waitingRooms.get(member.roomId)?.get(id);
    if (!waiter) return "not-found";
    const s = io.of("/").sockets.get(waiter.socketId);
    if (s?.data.waiting === waiter) return { waiter, s };
    waitingRooms.get(member.roomId)?.delete(id);
    sendWaitingList(member.roomId);
    return "not-found";
  };

  socket.on(
    "admitParticipant",
    moderation<{ id: string }>((member, { id }) => {
      const found = waiterFor(member, id);
      if (typeof found === "string") return found;
      if ((rooms.get(member.roomId)?.size ?? 0) >= config.maxRoomSize) return "room-full";
      if (serverFull()) return "server-full";
      const { waiter, s } = found;
      stopWaiting(s);
      // They join on the room's router, which is open while the sender is in the room.
      s.emit("admitted", joinSuccess(enter(s, waiter.claims, waiter.media, member.router)));
    }),
  );

  socket.on(
    "denyParticipant",
    moderation<{ id: string }>((member, { id }) => {
      const found = waiterFor(member, id);
      if (typeof found === "string") return found;
      stopWaiting(found.s);
      found.s.emit("denied", { by: member.name });
    }),
  );

  socket.on("disconnect", () =>
    inOrder(() => {
      stopWaiting(socket);
      const { member } = socket.data;
      if (!member || member.socketId !== socket.id) return;
      // Keep their place for a while: most drops are a brief network blip. The others see "reconnecting".
      update(member, () => {
        member.socketId = null;
      });
      member.graceTimer = setTimeout(() => remove(member, "disconnected"), config.reconnectGraceMs);
    }),
  );

  /** Someone started sharing: anyone else's share in the room ends, and they are told who took over. */
  const shareStarted = (member: Member) => {
    for (const other of others(member))
      if (isSharing(other.sfu))
        changeOther(other, "share-taken", member.name, () => closeSources(other.sfu, SHARE_SOURCES));
  };

  registerMediaHandlers(socket, { inOrder, others, socketOf, update, shareStarted });
}
