"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { io, type Socket } from "socket.io-client";
import type {
  ClientToServerEvents,
  JoinError,
  JoinResult,
  LeaveReason,
  MediaState,
  Participant,
  ParticipantId,
  RtcConfig,
  RoomId,
  ServerToClientEvents,
  SignalData,
  SignalMessage,
} from "@together/shared";

import { useAuth } from "@/contexts/AuthContext";
import { useLocalMedia, type LocalMedia } from "@/hooks/useLocalMedia";
import { fetchJoinTicket } from "@/lib/api";
import { SERVER_URL } from "@/lib/config";
import { createPeer, type Peer, type PeerState } from "@/lib/peer";

type SignalingSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

const JOIN_TIMEOUT_MS = 10000;
// After a reconnect, if rejoining fails because the server is busy or unreachable, try again this soon.
const REJOIN_RETRY_MS = 3000;

// One connection per tab, created on first use in the browser (never during static rendering).
// Socket.IO reconnects by itself after a drop; the provider then rejoins the room (see onConnect).
let socket: SignalingSocket | null = null;
function getSocket() {
  socket ??= io(SERVER_URL);
  return socket;
}

/**
 * Why joining failed: the server's JoinError, or before that, while asking for a join token:
 * "not-found" (no such meeting), "rate-limited" (too many attempts), "offline" (no answer).
 */
export type RoomError = JoinError | "not-found" | "rate-limited" | "offline";

export type RoomState =
  | { status: "idle" }
  | { status: "joining"; id: RoomId }
  | { status: "joined"; id: RoomId }
  | { status: "error"; id: RoomId; error: RoomError };

type SocketContextValue = {
  /** This device's camera and microphone, with its status and any error to show. */
  media: LocalMedia;
  /** Shorthand for media.stream; null until the camera is ready. */
  stream: MediaStream | null;
  room: RoomState;
  /** False while the connection to the signaling server is down. A call in progress keeps going. */
  serverOnline: boolean;
  /** You, as the others in the room see you (name from your account, or "Guest"); null outside a room. */
  self: Participant | null;
  /** Everyone else in the room, kept up to date by the server: names, microphone and camera, connection. */
  peers: Participant[];
  /** The other person in the room, once they have joined (calls are one-to-one for now). */
  remote: Participant | null;
  /** The other person's media; the room page attaches it to its <video> once that mounts. */
  remoteStream: MediaStream | null;
  /** The call's connection, while there is one: "reconnecting" while a broken network path is repaired. */
  callState: PeerState | null;
  /** Why the call failed, if it did; the room page shows it with a way out. */
  callError: string | null;
  /** Set when the other person leaves, until someone joins again. */
  remoteLeft: LeaveReason | null;
  /** The room you hung up in; its page shows "You left the meeting" instead of rejoining. */
  endedRoom: RoomId | null;
  /** Join a room and call whoever is already there. Needs the camera to be ready. Safe to repeat. */
  joinRoom: (id: RoomId) => void;
  /** Leave the room and close the call, keeping the camera on. Safe to repeat. */
  leaveRoom: () => void;
  /** Hang up: leave the room and turn the camera off. */
  hangUp: () => void;
  /** Forget the hang-up. On that room's page this rejoins: the camera comes back on and the room is joined. */
  clearEnded: () => void;
};

const SocketContext = createContext<SocketContextValue | null>(null);

export function useSocketContext() {
  const ctx = useContext(SocketContext);
  if (!ctx) throw new Error("useSocketContext must be used inside SocketContextProvider");
  return ctx;
}

/** Someone who sent us a call before the server told us about them (e.g. right after a reconnect). */
const unknownParticipant = (id: ParticipantId): Participant => ({
  id,
  name: "Guest",
  guest: true,
  connection: "connected",
  audio: true,
  video: true,
});

export function SocketContextProvider({ children }: { children: ReactNode }) {
  const media = useLocalMedia();
  const stream = media.stream;
  const [room, setRoom] = useState<RoomState>({ status: "idle" });
  const [serverOnline, setServerOnline] = useState(true);
  const [self, setSelf] = useState<Participant | null>(null);
  const [peers, setPeers] = useState<Participant[]>([]);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [callState, setCallState] = useState<PeerState | null>(null);
  const [callError, setCallError] = useState<string | null>(null);
  const [remoteLeft, setRemoteLeft] = useState<LeaveReason | null>(null);
  const [endedRoom, setEndedRoom] = useState<RoomId | null>(null);
  // Join tokens are fetched with the signed-in account, so the others see its name (or "Guest").
  const { callApi } = useAuth();
  const remote = peers[0] ?? null;

  // Socket handlers are registered once, so they read the latest values through refs.
  const streamRef = useRef(stream);
  useEffect(() => {
    streamRef.current = stream;
  }, [stream]);
  const peersRef = useRef(peers);
  useEffect(() => {
    peersRef.current = peers;
  }, [peers]);
  /** Our microphone and camera state, sent when joining and whenever it changes. */
  const mediaStateRef = useRef<MediaState>({ audio: media.audioEnabled, video: media.videoEnabled });
  /** STUN/TURN settings from the last successful join; TURN credentials in it expire. */
  const rtcRef = useRef<RtcConfig>({ iceServers: [], iceTransportPolicy: "all" });
  /** The room we are in, set once the server confirms the join. */
  const roomRef = useRef<RoomId | null>(null);
  /** Our private token for that room, to keep our place if the connection to the server drops. */
  const resumeRef = useRef<{ roomId: RoomId; token: string } | null>(null);
  /** Increases on every join and leave, so a late reply to an earlier join is ignored. */
  const joinAttemptRef = useRef(0);
  /** The call in progress and who it is with; signals from anyone else, or another session, are ignored. */
  const connectionRef = useRef<{ remoteId: ParticipantId; peer: Peer } | null>(null);

  // Tell the room when we mute or turn the camera off. Before the join is confirmed there is no room
  // to tell; the join itself carries the state (and applyJoin catches a change made meanwhile).
  useEffect(() => {
    mediaStateRef.current = { audio: media.audioEnabled, video: media.videoEnabled };
    if (roomRef.current) getSocket().emit("updateMedia", mediaStateRef.current);
  }, [media.audioEnabled, media.videoEnabled]);

  const closeConnection = useCallback(() => {
    connectionRef.current?.peer.destroy();
    connectionRef.current = null;
    setRemoteStream(null);
    setCallState(null);
    setCallError(null);
  }, []);

  // Starts a call with one person, replacing any previous one.
  const startPeer = useCallback(
    (remoteId: ParticipantId, initiator: boolean, mediaStream: MediaStream, session?: string) => {
      closeConnection();
      const isCurrent = () => connectionRef.current?.peer === peer;
      const peer = createPeer({
        initiator,
        session,
        stream: mediaStream,
        rtc: rtcRef.current,
        onSignal: (data: SignalData) => getSocket().emit("signal", { to: remoteId, data, session: peer.session }),
        onStream: (s) => {
          if (isCurrent()) setRemoteStream(s);
        },
        onStateChange: (state) => {
          if (isCurrent()) setCallState(state);
        },
        onError: (error) => {
          console.error("Call failed:", error, error.cause ?? "");
          if (isCurrent()) setCallError(error.message);
        },
      });
      connectionRef.current = { remoteId, peer };
      setCallState("connecting");
      return peer;
    },
    [closeConnection],
  );

  // A new stream means a device was switched or replaced: send its tracks in the call in progress.
  useEffect(() => {
    if (stream) connectionRef.current?.peer.replaceTracks(stream);
  }, [stream]);

  /** Applies a successful join: remembers the room, and calls whoever is there if we have no call with them. */
  const applyJoin = useCallback(
    (id: RoomId, result: Extract<JoinResult, { ok: true }>) => {
      roomRef.current = id;
      rtcRef.current = result.rtc;
      resumeRef.current = { roomId: id, token: result.resume };
      setRoom({ status: "joined", id });
      setSelf(result.self);
      // Muted or turned the camera off while the join was on its way.
      const { audio, video } = mediaStateRef.current;
      if (result.self.audio !== audio || result.self.video !== video)
        getSocket().emit("updateMedia", mediaStateRef.current);

      const [other] = result.peers;
      const connection = connectionRef.current;
      // Nobody else listed while a call is running: the server restarted and they have not rejoined yet.
      // Keep the call and who it is with; they will be back.
      if (!other) {
        if (!connection) setPeers([]);
        return;
      }
      setPeers(result.peers);
      setRemoteLeft(null);
      if (connection?.remoteId === other.id) {
        // Still the same person and the same call: just hand it the fresh TURN credentials.
        connection.peer.refresh(result.rtc);
        return;
      }
      // Whoever joins (or comes back) second makes the offer.
      const mediaStream = streamRef.current;
      if (!mediaStream) return;
      startPeer(other.id, true, mediaStream);
    },
    [startPeer],
  );

  /** Gets a join token for the room, then joins with it. Every join, and every rejoin, uses a fresh token. */
  const sendJoin = useCallback(
    async (id: RoomId, onFailure: (error: RoomError) => void) => {
      const attempt = joinAttemptRef.current;
      const ticket = await fetchJoinTicket(callApi, id);
      // Left, or started another join, while the token was on its way.
      if (attempt !== joinAttemptRef.current) return;
      if (!ticket.ok) {
        const { error } = ticket.error;
        return onFailure(
          error === "meeting-not-found" ? "not-found" : error === "too-many-attempts" ? "rate-limited" : "offline",
        );
      }
      const resume = resumeRef.current?.roomId === id ? resumeRef.current.token : undefined;
      getSocket()
        .timeout(JOIN_TIMEOUT_MS)
        .emit(
          "joinRoom",
          { roomId: id, token: ticket.data.token, resume, media: mediaStateRef.current },
          (err, result) => {
            if (attempt !== joinAttemptRef.current) return;
            if (err) return onFailure("offline");
            if (!result.ok) return onFailure(result.error);
            applyJoin(id, result);
          },
        );
    },
    [applyJoin, callApi],
  );

  useEffect(() => {
    const s = getSocket();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const onPeerJoined = (participant: Participant) => {
      // They send the offer; we answer it in onSignal.
      if (!roomRef.current) return;
      setPeers((current) => [...current.filter((p) => p.id !== participant.id), participant]);
      setRemoteLeft(null);
    };
    const onPeerLeft = ({ id, reason }: { id: ParticipantId; reason: LeaveReason }) => {
      if (connectionRef.current?.remoteId === id) closeConnection();
      if (!peersRef.current.some((p) => p.id === id)) return;
      setPeers((current) => current.filter((p) => p.id !== id));
      setRemoteLeft(reason);
    };
    const onParticipantUpdated = (participant: Participant) => {
      if (!roomRef.current) return;
      setPeers((current) => current.map((p) => (p.id === participant.id ? participant : p)));
    };
    const onSignal = ({ from, data, session }: SignalMessage & { from: ParticipantId }) => {
      if (!roomRef.current) return;
      const connection = connectionRef.current;
      const sameCall = connection?.remoteId === from && connection.peer.session === session;
      if (sameCall) return connection.peer.signal(data); // an answer, or a repair offer for this call
      if (data.type !== "offer") return; // an answer for a call we no longer have
      const mediaStream = streamRef.current;
      if (!mediaStream) return;
      // A new call from someone, e.g. after they refreshed the page.
      startPeer(from, false, mediaStream, session).signal(data);
      setPeers((current) => (current.some((p) => p.id === from) ? current : [...current, unknownParticipant(from)]));
      setRemoteLeft(null);
    };
    // After a dropped connection to the server, Socket.IO reconnects on its own: rejoin the room with a
    // fresh join token and our resume token, so we keep our place. The call itself goes directly between
    // browsers and keeps running.
    const rejoin = () => {
      clearTimeout(retryTimer);
      const id = roomRef.current;
      if (!id || !s.connected) return;
      void sendJoin(id, (error) => {
        if (roomRef.current !== id) return;
        if (error === "offline" || error === "rate-limited") {
          retryTimer = setTimeout(rejoin, REJOIN_RETRY_MS);
          return;
        }
        // Our place was given away (we were gone too long and someone else joined), or the meeting is gone.
        roomRef.current = null;
        closeConnection();
        setRoom({ status: "error", id, error });
      });
    };
    const onConnect = () => {
      setServerOnline(true);
      rejoin();
    };
    const onDisconnect = () => setServerOnline(false);
    // Closing or reloading the page: leave now, so the other person is told at once rather than after
    // the reconnect grace period.
    const onPageHide = () => {
      if (roomRef.current) s.emit("leaveRoom");
    };

    s.on("peerJoined", onPeerJoined);
    s.on("peerLeft", onPeerLeft);
    s.on("participantUpdated", onParticipantUpdated);
    s.on("signal", onSignal);
    s.on("connect", onConnect);
    s.on("disconnect", onDisconnect);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      clearTimeout(retryTimer);
      s.off("peerJoined", onPeerJoined);
      s.off("peerLeft", onPeerLeft);
      s.off("participantUpdated", onParticipantUpdated);
      s.off("signal", onSignal);
      s.off("connect", onConnect);
      s.off("disconnect", onDisconnect);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [closeConnection, startPeer, sendJoin]);

  const joinRoom = useCallback(
    (id: RoomId) => {
      joinAttemptRef.current++;
      setRoom({ status: "joining", id });
      setRemoteLeft(null);
      void sendJoin(id, (error) => setRoom({ status: "error", id, error }));
    },
    [sendJoin],
  );

  const leaveRoom = useCallback(() => {
    joinAttemptRef.current++;
    roomRef.current = null;
    resumeRef.current = null;
    closeConnection();
    getSocket().emit("leaveRoom");
    setSelf(null);
    setPeers([]);
    setRemoteLeft(null);
    setRoom({ status: "idle" });
  }, [closeConnection]);

  const hangUp = () => {
    setEndedRoom(roomRef.current);
    leaveRoom();
    media.stop();
  };

  // Clearing the hang-up is enough: the room page turns the camera back on and joins once it is ready.
  const clearEnded = useCallback(() => setEndedRoom(null), []);

  return (
    <SocketContext.Provider
      value={{
        media,
        stream,
        room,
        serverOnline,
        self,
        peers,
        remote,
        remoteStream,
        callState,
        callError,
        remoteLeft,
        endedRoom,
        joinRoom,
        leaveRoom,
        hangUp,
        clearEnded,
      }}
    >
      {children}
    </SocketContext.Provider>
  );
}
