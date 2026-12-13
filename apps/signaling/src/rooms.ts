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
// Every handler is safe to repeat: joining the room you are in, or leaving when you are in none,
// changes nothing and notifies nobody.
//
// Media goes through the server (media/sfu.ts): each room has a router, made when the first person
// joins and closed when the last one leaves, and each member's transports, microphone and camera live
// on it (media/handlers.ts). A member whose connection drops keeps their media too: it does not go
// through this connection, so the call carries on while they reconnect.

import { randomBytes, randomUUID } from "node:crypto";
import type { Server, Socket } from "socket.io";
import {
  isMediaState,
  isReaction,
  isRole,
  isRoomId,
  type ChatReply,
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
  type Participant,
  type ParticipantId,
  type RoomId,
  type ServerToClientEvents,
} from "@together/shared";

import { verifyJoinToken, type JoinClaims } from "./auth/tokens.js";
import { chatHistory, forgetChat, postChat } from "./chat.js";
import { allowEvent, type RecentTimes } from "./limits.js";
import { config } from "./config.js";
import { rtcConfigFor } from "./ice.js";
import {
  closeMemberMedia,
  newMemberMedia,
  producersOf,
  registerMediaHandlers,
  type MemberMedia,
} from "./media/handlers.js";
import { closeRouter, onActiveSpeaker, routerFor, type Router } from "./media/sfu.js";
import { canModerate, newRoomRules, nextHost, roleForNewcomer, type RoomRules } from "./roles.js";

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
};

/** Each person may send this many reactions in any window of this length; more are refused ("too-fast"). */
export const REACTION_BURST = 10;
export const REACTION_WINDOW_MS = 5000;

/** What the server remembers about each connection. */
export type SocketData = { member?: Member };

type AppServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
export type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

/** Until a browser says otherwise, assume its microphone and camera are on (as they start). */
const MEDIA_ON: MediaState = { audio: true, video: true };

/** Members of every room, and the same members by resume token. One per server process. */
const rooms = new Map<RoomId, Map<ParticipantId, Member>>();
const byResume = new Map<string, Member>();
/** Each open room's lock and removed accounts; forgotten with the room. */
const roomRules = new Map<RoomId, RoomRules>();

const others = (member: Member): Member[] =>
  [...(rooms.get(member.roomId)?.values() ?? [])].filter((m) => m.id !== member.id);

const asParticipant = (m: Member): Participant => ({
  id: m.id,
  name: m.name,
  guest: m.userId === null,
  connection: m.socketId ? "connected" : "reconnecting",
  hand: m.hand,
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
  const mic = member.sfu.producers.get("audio");
  if (!mic || mic.closed) return;
  (member.media.audio ? mic.resume() : mic.pause()).catch((error: unknown) =>
    console.warn("Could not pause or resume a microphone:", error instanceof Error ? error.message : error),
  );
}

/** Tells everyone in a room, the speaker included, who is speaking now. Registered once at startup. */
export function announceActiveSpeakers(io: AppServer) {
  onActiveSpeaker((roomId, id) => {
    for (const m of rooms.get(roomId)?.values() ?? []) if (m.socketId) io.to(m.socketId).emit("activeSpeaker", { id });
  });
}

const sameParticipant = (a: Participant, b: Participant) =>
  (Object.keys(a) as (keyof Participant)[]).every((key) => a[key] === b[key]);

export function registerRoomHandlers(io: AppServer, socket: AppSocket) {
  // Events from one connection are handled one at a time, in the order they were sent. Joining waits
  // for the token check, and without this a "leave" sent right after a "join" could run first and
  // leave a member behind in the room.
  let queue = Promise.resolve();
  const inOrder = (task: () => void | Promise<void>) => {
    queue = queue.then(task).catch((error: unknown) => console.error("Signaling event failed:", error));
  };

  /** Tells the rest of a member's room something, at whichever sockets they are connected on. */
  const notifyRoom = (member: Member, send: (to: ReturnType<AppServer["to"]>) => void) => {
    for (const m of others(member)) if (m.socketId) send(io.to(m.socketId));
  };

  /** A member's current connection, while they have one. */
  const socketOf = (member: Member) => (member.socketId ? (io.of("/").sockets.get(member.socketId) ?? null) : null);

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
    if (room.size === 0) {
      rooms.delete(member.roomId);
      roomRules.delete(member.roomId);
      closeRouter(member.roomId);
      forgetChat(member.roomId);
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

  /** Attaches this socket to a member, detaching any socket the member had before. */
  const attach = (member: Member) => {
    clearTimeout(member.graceTimer);
    member.graceTimer = undefined;
    if (member.socketId && member.socketId !== socket.id) {
      const previous = io.of("/").sockets.get(member.socketId);
      if (previous) previous.data.member = undefined;
    }
    member.socketId = socket.id;
    socket.data.member = member;
  };

  const join = async (payload: Parameters<ClientToServerEvents["joinRoom"]>[0], ack: unknown) => {
    // A client that sends no callback can still join; it just gets no reply.
    const reply = (result: JoinResult) => (typeof ack === "function" ? ack(result) : undefined);
    const roomId = payload?.roomId;
    if (!isRoomId(roomId)) return reply({ ok: false, error: "invalid-room" });
    const claims: JoinClaims | null = await verifyJoinToken(payload?.token);
    if (claims?.roomId !== roomId) return reply({ ok: false, error: "invalid-token" });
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
    const welcome = (member: Member) =>
      reply({
        ok: true,
        self: asParticipant(member),
        peers: others(member).map(asParticipant),
        rtc: rtcConfigFor(config.ice, member.id),
        router: member.router.rtpCapabilities as unknown as MediasoupObject,
        producers: producersOf(others(member)),
        activeSpeaker: speakerIn(member),
        chat: chatHistory(member.roomId),
        locked: roomRules.get(member.roomId)?.locked ?? false,
        resume: member.resume,
      });
    /** The name and account come from the token; the browser cannot choose them. */
    const identify = (member: Member) => {
      member.name = claims.name;
      member.userId = claims.userId;
      member.creator = claims.creator;
      // Muted by someone else: rejoining does not turn the microphone back on; only they can.
      if (media) member.media = member.mutedBy ? { ...media, audio: false } : media;
    };

    // Already in this room on this connection: nothing changes.
    const current = socket.data.member;
    if (current?.roomId === roomId) return welcome(current);

    // Coming back after a dropped connection: same identity, and the others just see them reconnected.
    const returning = typeof payload?.resume === "string" ? byResume.get(payload.resume) : undefined;
    if (returning?.roomId === roomId) {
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
    if ((rooms.get(roomId)?.size ?? 0) >= limit) return reply({ ok: false, error: "room-full", limit });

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
    };
    if (!rooms.has(roomId)) rooms.set(roomId, new Map());
    rooms.get(roomId)!.set(member.id, member);
    byResume.set(member.resume, member);
    attach(member);
    notifyRoom(member, (to) => to.emit("peerJoined", asParticipant(member)));
    welcome(member);
  };

  socket.on("joinRoom", (payload, ack) => inOrder(() => join(payload, ack)));

  socket.on("leaveRoom", () =>
    inOrder(() => {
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
      for (const m of rooms.get(member.roomId)?.values() ?? [])
        if (m.socketId) io.to(m.socketId).emit("chatMessage", result);
      reply({ ok: true, message: result });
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

  socket.on("disconnect", () =>
    inOrder(() => {
      const { member } = socket.data;
      if (!member || member.socketId !== socket.id) return;
      // Keep their place for a while: most drops are a brief network blip. The others see "reconnecting".
      update(member, () => {
        member.socketId = null;
      });
      member.graceTimer = setTimeout(() => remove(member, "disconnected"), config.reconnectGraceMs);
    }),
  );

  registerMediaHandlers(socket, { inOrder, others, socketOf });
}
