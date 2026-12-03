// Room membership for one-to-one calls.
//
// People in a room are tracked as members with a server-made ID, not by socket: a socket ID changes
// whenever a connection drops and comes back. A member whose socket drops keeps their place for a
// grace period, and can reclaim it with the private resume token they were given when joining.
//
// Every handler is safe to repeat: joining the room you are in, or leaving when you are in none,
// changes nothing and notifies nobody.

import { randomBytes, randomUUID } from "node:crypto";
import type { Server, Socket } from "socket.io";
import {
  MAX_ROOM_SIZE,
  isRoomId,
  isSessionId,
  isSignalData,
  type ClientToServerEvents,
  type JoinResult,
  type LeaveReason,
  type Participant,
  type ParticipantId,
  type RoomId,
  type ServerToClientEvents,
} from "@together/shared";

import { config } from "./config.js";
import { rtcConfigFor } from "./ice.js";

type Member = {
  id: ParticipantId;
  /** Private to the member's browser; proves a reconnecting socket is the same person. */
  resume: string;
  name: string;
  roomId: RoomId;
  /** Null while their connection is down and the grace period runs. */
  socketId: string | null;
  graceTimer?: NodeJS.Timeout;
};

/** What the server remembers about each connection. */
export type SocketData = { member?: Member };

type AppServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

const MAX_NAME_LENGTH = 60;

function cleanName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim().slice(0, MAX_NAME_LENGTH) : "";
  return name || "Guest";
}

/** Members of every room, and the same members by resume token. One per server process. */
const rooms = new Map<RoomId, Map<ParticipantId, Member>>();
const byResume = new Map<string, Member>();

const others = (member: Member): Member[] =>
  [...(rooms.get(member.roomId)?.values() ?? [])].filter((m) => m.id !== member.id);

const asParticipant = (m: Member): Participant => ({ id: m.id, name: m.name });

export function registerRoomHandlers(io: AppServer, socket: AppSocket) {
  /** Tells the rest of a member's room something, at whichever sockets they are connected on. */
  const notifyRoom = (member: Member, send: (to: ReturnType<AppServer["to"]>) => void) => {
    for (const m of others(member)) if (m.socketId) send(io.to(m.socketId));
  };

  /** Removes a member for good and tells the rest of their room why. */
  const remove = (member: Member, reason: LeaveReason) => {
    const room = rooms.get(member.roomId);
    if (!room?.has(member.id)) return;
    clearTimeout(member.graceTimer);
    room.delete(member.id);
    if (room.size === 0) rooms.delete(member.roomId);
    byResume.delete(member.resume);
    notifyRoom(member, (to) => to.emit("peerLeft", { id: member.id, reason }));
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

  socket.on("joinRoom", (payload, ack) => {
    // A client that sends no callback can still join; it just gets no reply.
    const reply = (result: JoinResult) => (typeof ack === "function" ? ack(result) : undefined);
    const roomId = payload?.roomId;
    if (!isRoomId(roomId)) return reply({ ok: false, error: "invalid-room" });
    const name = cleanName(payload?.name);
    const welcome = (member: Member) =>
      reply({
        ok: true,
        peers: others(member).map(asParticipant),
        rtc: rtcConfigFor(config.ice, member.id),
        resume: member.resume,
      });

    // Already in this room on this connection: nothing changes.
    const current = socket.data.member;
    if (current?.roomId === roomId) return welcome(current);

    // Coming back after a dropped connection: same identity, and nobody is told anything.
    const returning = typeof payload?.resume === "string" ? byResume.get(payload.resume) : undefined;
    if (returning?.roomId === roomId) {
      if (current) remove(current, "left");
      attach(returning);
      returning.name = name;
      return welcome(returning);
    }

    // Members whose connection is down still hold their place until their grace period ends.
    if ((rooms.get(roomId)?.size ?? 0) >= MAX_ROOM_SIZE) return reply({ ok: false, error: "room-full" });

    if (current) remove(current, "left");
    const member: Member = {
      id: randomUUID(),
      resume: randomBytes(18).toString("base64url"),
      name,
      roomId,
      socketId: null,
    };
    if (!rooms.has(roomId)) rooms.set(roomId, new Map());
    rooms.get(roomId)!.set(member.id, member);
    byResume.set(member.resume, member);
    attach(member);
    notifyRoom(member, (to) => to.emit("peerJoined", asParticipant(member)));
    welcome(member);
  });

  socket.on("leaveRoom", () => {
    const { member } = socket.data;
    if (!member) return;
    socket.data.member = undefined;
    remove(member, "left");
  });

  socket.on("disconnect", () => {
    const { member } = socket.data;
    if (!member || member.socketId !== socket.id) return;
    // Keep their place for a while: most drops are a brief network blip.
    member.socketId = null;
    member.graceTimer = setTimeout(() => remove(member, "disconnected"), config.reconnectGraceMs);
  });

  socket.on("signal", (payload) => {
    const { member } = socket.data;
    const to = payload?.to;
    if (!member || !isSignalData(payload?.data) || !isSessionId(payload?.session) || typeof to !== "string") return;
    // Only pass messages between people in the same room, and only to someone who is connected.
    const target = rooms.get(member.roomId)?.get(to);
    if (!target?.socketId || target === member) return;
    io.to(target.socketId).emit("signal", { from: member.id, data: payload.data, session: payload.session });
  });
}
