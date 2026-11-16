// Room membership for one-to-one calls, using Socket.IO's own rooms.
// Every handler is safe to repeat: joining the room you are in, or leaving when you are in none,
// changes nothing and notifies nobody.

import type { Server, Socket } from "socket.io";
import {
  MAX_ROOM_SIZE,
  isRoomId,
  isSignalData,
  type ClientToServerEvents,
  type JoinResult,
  type Participant,
  type RoomId,
  type ServerToClientEvents,
} from "@together/shared";

/** What the server remembers about each connection. */
export type SocketData = { roomId?: RoomId; name: string };

type AppServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

const MAX_NAME_LENGTH = 60;

function cleanName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim().slice(0, MAX_NAME_LENGTH) : "";
  return name || "Guest";
}

export function registerRoomHandlers(io: AppServer, socket: AppSocket) {
  socket.data.name = "Guest";

  const membersOf = (roomId: RoomId): Participant[] =>
    [...(io.of("/").adapter.rooms.get(roomId) ?? [])]
      .filter((id) => id !== socket.id)
      .map((id) => ({ id, name: io.of("/").sockets.get(id)?.data.name ?? "Guest" }));

  const leave = () => {
    const { roomId } = socket.data;
    if (!roomId) return;
    socket.data.roomId = undefined;
    void socket.leave(roomId);
    socket.to(roomId).emit("peerLeft", { id: socket.id });
  };

  socket.on("joinRoom", (payload, ack) => {
    // A client that sends no callback can still join; it just gets no reply.
    const reply = (result: JoinResult) => (typeof ack === "function" ? ack(result) : undefined);
    const roomId = payload?.roomId;
    if (!isRoomId(roomId)) return reply({ ok: false, error: "invalid-room" });

    socket.data.name = cleanName(payload?.name);
    if (socket.data.roomId === roomId) return reply({ ok: true, peers: membersOf(roomId) });

    const peers = membersOf(roomId);
    if (peers.length >= MAX_ROOM_SIZE) return reply({ ok: false, error: "room-full" });

    leave();
    socket.data.roomId = roomId;
    void socket.join(roomId);
    socket.to(roomId).emit("peerJoined", { id: socket.id, name: socket.data.name });
    reply({ ok: true, peers });
  });

  socket.on("leaveRoom", leave);
  socket.on("disconnect", leave);

  socket.on("signal", (payload) => {
    const { roomId } = socket.data;
    const to = payload?.to;
    if (!roomId || !isSignalData(payload?.data) || typeof to !== "string" || to === socket.id) return;
    // Only pass messages between people in the same room.
    if (!io.of("/").adapter.rooms.get(roomId)?.has(to)) return;
    io.to(to).emit("signal", { from: socket.id, data: payload.data });
  });
}
