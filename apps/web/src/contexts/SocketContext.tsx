"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { io, type Socket } from "socket.io-client";
import type {
  ClientToServerEvents,
  JoinError,
  Participant,
  RoomId,
  ServerToClientEvents,
  SignalData,
  SocketId,
} from "@together/shared";

import { useLocalMedia, type LocalMedia } from "@/hooks/useLocalMedia";
import { createPeer, type Peer } from "@/lib/peer";

type SignalingSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

const SIGNALING_URL = process.env.NEXT_PUBLIC_SIGNALING_URL ?? "http://localhost:5000";
const JOIN_TIMEOUT_MS = 10000;

// One connection per tab, created on first use in the browser (never during static rendering).
let socket: SignalingSocket | null = null;
function getSocket() {
  socket ??= io(SIGNALING_URL);
  return socket;
}

export type RoomState =
  | { status: "idle" }
  | { status: "joining"; id: RoomId }
  | { status: "joined"; id: RoomId }
  /** "offline": the server did not answer in time. */
  | { status: "error"; id: RoomId; error: JoinError | "offline" };

type SocketContextValue = {
  /** This device's camera and microphone, with its status and any error to show. */
  media: LocalMedia;
  /** Shorthand for media.stream; null until the camera is ready. */
  stream: MediaStream | null;
  room: RoomState;
  /** The other person in the room, once they have joined. */
  remote: Participant | null;
  /** The other person's media; the room page attaches it to its <video> once that mounts. */
  remoteStream: MediaStream | null;
  /** Why the call failed, if it did; the room page shows it with a way out. */
  callError: string | null;
  /** Join a room and call whoever is already there. Needs the camera to be ready. Safe to repeat. */
  joinRoom: (id: RoomId) => void;
  /** Leave the room and close the call, keeping the camera on. Safe to repeat. */
  leaveRoom: () => void;
  /** Hang up: leave the room, turn the camera off and go back to the start page. */
  leaveCall: () => void;
};

const SocketContext = createContext<SocketContextValue | null>(null);

export function useSocketContext() {
  const ctx = useContext(SocketContext);
  if (!ctx) throw new Error("useSocketContext must be used inside SocketContextProvider");
  return ctx;
}

export function SocketContextProvider({ children }: { children: ReactNode }) {
  const media = useLocalMedia();
  const stream = media.stream;
  const [room, setRoom] = useState<RoomState>({ status: "idle" });
  const [remote, setRemote] = useState<Participant | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [callError, setCallError] = useState<string | null>(null);
  // No way to set a name yet; the server and the other person see "Guest".
  const name = "Guest";

  // Socket handlers are registered once, so they read the latest values through refs.
  const streamRef = useRef(stream);
  useEffect(() => {
    streamRef.current = stream;
  }, [stream]);
  /** The room we are in, set once the server confirms the join. */
  const roomRef = useRef<RoomId | null>(null);
  /** Increases on every join and leave, so a late reply to an earlier join is ignored. */
  const joinAttemptRef = useRef(0);
  /** The call in progress and who it is with; signals from anyone else are ignored. */
  const connectionRef = useRef<{ remoteId: SocketId; peer: Peer } | null>(null);

  const closeConnection = useCallback(() => {
    connectionRef.current?.peer.destroy();
    connectionRef.current = null;
    setRemoteStream(null);
    setCallError(null);
  }, []);

  // Starts a call with one person, replacing any previous one.
  const startPeer = useCallback(
    (remoteId: SocketId, initiator: boolean, mediaStream: MediaStream) => {
      closeConnection();
      const isCurrent = () => connectionRef.current?.peer === peer;
      const peer = createPeer({
        initiator,
        stream: mediaStream,
        onSignal: (data: SignalData) => getSocket().emit("signal", { to: remoteId, data }),
        onStream: (s) => {
          if (isCurrent()) setRemoteStream(s);
        },
        onError: (error) => {
          console.error("Call failed:", error, error.cause ?? "");
          if (isCurrent()) setCallError(error.message);
        },
      });
      connectionRef.current = { remoteId, peer };
      return peer;
    },
    [closeConnection],
  );

  useEffect(() => {
    const s = getSocket();
    const onPeerJoined = (participant: Participant) => {
      // They send the offer; we answer it in onSignal.
      if (roomRef.current) setRemote(participant);
    };
    const onPeerLeft = ({ id }: { id: SocketId }) => {
      if (connectionRef.current?.remoteId === id) closeConnection();
      setRemote((current) => (current?.id === id ? null : current));
    };
    const onSignal = ({ from, data }: { from: SocketId; data: SignalData }) => {
      if (!roomRef.current) return;
      if (data.type === "offer") {
        const mediaStream = streamRef.current;
        if (!mediaStream) return;
        // A new offer from someone, e.g. after they refreshed the page, starts a fresh call.
        startPeer(from, false, mediaStream).signal(data);
        setRemote((current) => (current?.id === from ? current : { id: from, name: "Guest" }));
      } else if (connectionRef.current?.remoteId === from) {
        connectionRef.current.peer.signal(data);
      }
    };

    s.on("peerJoined", onPeerJoined);
    s.on("peerLeft", onPeerLeft);
    s.on("signal", onSignal);
    return () => {
      s.off("peerJoined", onPeerJoined);
      s.off("peerLeft", onPeerLeft);
      s.off("signal", onSignal);
    };
  }, [closeConnection, startPeer]);

  const joinRoom = useCallback(
    (id: RoomId) => {
      const attempt = ++joinAttemptRef.current;
      setRoom({ status: "joining", id });
      getSocket()
        .timeout(JOIN_TIMEOUT_MS)
        .emit("joinRoom", { roomId: id, name }, (err, result) => {
          if (attempt !== joinAttemptRef.current) return;
          if (err) return setRoom({ status: "error", id, error: "offline" });
          if (!result.ok) return setRoom({ status: "error", id, error: result.error });
          roomRef.current = id;
          setRoom({ status: "joined", id });
          // Whoever joins second makes the offer.
          const [other] = result.peers;
          const mediaStream = streamRef.current;
          if (other && mediaStream) {
            setRemote(other);
            startPeer(other.id, true, mediaStream);
          }
        });
    },
    [startPeer],
  );

  const leaveRoom = useCallback(() => {
    joinAttemptRef.current++;
    roomRef.current = null;
    closeConnection();
    getSocket().emit("leaveRoom");
    setRemote(null);
    setRoom({ status: "idle" });
  }, [closeConnection]);

  const leaveCall = () => {
    leaveRoom();
    media.stop();
    window.location.replace("/");
  };

  return (
    <SocketContext.Provider
      value={{ media, stream, room, remote, remoteStream, callError, joinRoom, leaveRoom, leaveCall }}
    >
      {children}
    </SocketContext.Provider>
  );
}
