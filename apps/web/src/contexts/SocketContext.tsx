"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { io, type Socket } from "socket.io-client";
import type {
  ChatError,
  ChatMessage,
  ClientToServerEvents,
  JoinError,
  JoinSuccess,
  LeaveReason,
  MediaState,
  ModerationError,
  ModerationReply,
  Participant,
  ParticipantId,
  ProducerInfo,
  Reaction,
  ReactionError,
  ReactionEvent,
  Role,
  RoomId,
  SelfChange,
  ServerToClientEvents,
  WaitingPerson,
} from "@together/shared";

import { useAuth } from "@/contexts/AuthContext";
import { useLocalMedia, type LocalMedia } from "@/hooks/useLocalMedia";
import { fetchJoinTicket } from "@/lib/api";
import { SERVER_URL } from "@/lib/config";
import { createMediaSession, type CallState, type MediaSession } from "@/lib/mediaSession";

type SignalingSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

const JOIN_TIMEOUT_MS = 10000;
const CHAT_TIMEOUT_MS = 10000;
/** How long a reaction stays on screen (the tile's animation lasts as long). */
export const REACTION_SHOW_MS = 4000;
// After a reconnect, if rejoining fails because the server is busy or unreachable, try again this soon.
const REJOIN_RETRY_MS = 3000;

// One connection per tab, created on first use in the browser (never during static rendering).
// Socket.IO reconnects by itself after a drop; the provider then rejoins the room (see onConnect).
let socket: SignalingSocket | null = null;
function getSocket() {
  if (!socket) {
    const s = io(SERVER_URL);
    // The server turned the connection away (too many from this network address). Socket.IO does not
    // try again by itself after that, so wait and try again.
    s.on("connect_error", () => {
      if (!s.active) setTimeout(() => s.connect(), REJOIN_RETRY_MS);
    });
    socket = s;
  }
  return socket;
}

/**
 * Why joining failed: the server's JoinError, or before that, while asking for a join token:
 * "not-found" (no such meeting), "rate-limited" (too many attempts), "offline" (no answer). Or, after
 * waiting to be let in: "denied" (a host or moderator turned you away).
 */
export type RoomError = JoinError | "not-found" | "rate-limited" | "offline" | "denied";

export type RoomState =
  | { status: "idle" }
  | { status: "joining"; id: RoomId }
  /** In the waiting room, until a host or moderator lets you in or turns you away. */
  | { status: "waiting"; id: RoomId }
  | { status: "joined"; id: RoomId }
  /** `limit`: for "room-full", how many people the meeting holds. `by`: for "removed" and "denied", who did it. */
  | { status: "error"; id: RoomId; error: RoomError; limit?: number; by?: string };

/** Someone who left, as the room page tells it. */
export type Departure = { name: string; reason: LeaveReason };

/** Someone who just raised their hand, as the room page tells it (a new object each time). */
export type HandRaised = { name: string };

/** Something a host or moderator did that concerns you, as the room page tells it (a new object each time). */
export type ModerationNotice = { text: string };

/** Why a moderation request was not done: the server's ModerationError, or "offline". */
export type ModerateError = ModerationError | "offline";

/** What the room page says when someone else changed you. */
function selfChangeText(change: SelfChange, role: Role): string {
  const by = change.by;
  if (change.kind === "muted") return `${by ?? "Someone"} muted you`;
  if (change.kind === "hand-lowered") return `${by ?? "Someone"} lowered your hand`;
  const now = role === "host" ? "the host" : role === "moderator" ? "a moderator" : "a participant";
  return by ? `${by} made you ${now}` : `You're now ${now}`;
}

/** Why a reaction was not sent: the server's ReactionError, or "offline". */
export type SendReactionError = ReactionError | "offline";

/** Why a chat message was not sent: the server's ChatError, or "offline" (no answer from the server). */
export type SendChatError = ChatError | "offline";

/**
 * Adds messages to the ones we have, by ID: the same message can arrive twice (as chatMessage and as
 * the reply to sendChat, or again in the history sent on a rejoin). Kept in the order they were sent.
 */
function mergeChat(current: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const known = new Set(current.map((m) => m.id));
  const added = incoming.filter((m) => !known.has(m.id));
  if (added.length === 0) return current;
  return [...current, ...added].sort((a, b) => a.sentAt - b.sentAt);
}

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
  /** Everyone else's media, by participant ID, once it arrives; the room page shows each in a tile. */
  remoteStreams: Map<ParticipantId, MediaStream>;
  /** Whoever spoke last, you included, while they are in the room; null before anyone has. */
  activeSpeaker: ParticipantId | null;
  /** The call's media connection, while there is one: "reconnecting" while a broken network path is repaired. */
  callState: CallState | null;
  /** Why the call failed, if it did; the room page shows it with a way out. */
  callError: string | null;
  /** The last person who left, until someone joins (or you leave). */
  lastLeft: Departure | null;
  /** The room you hung up in; its page shows "You left the meeting" instead of rejoining. */
  endedRoom: RoomId | null;
  /** The room's chat, oldest first: what was said before you joined (kept while the meeting is open), then since. */
  chat: ChatMessage[];
  /** Sends a chat message to everyone in the room. Resolves to null once the server has it, or why not. */
  sendChat: (text: string) => Promise<SendChatError | null>;
  /** Reactions on screen now, yours included; each goes after REACTION_SHOW_MS. */
  reactions: ReactionEvent[];
  /** Sends a reaction to everyone in the room. Resolves to null once the server has it, or why not. */
  react: (emoji: Reaction) => Promise<SendReactionError | null>;
  /** Raise or lower your hand; `self.hand` follows at once. */
  raiseHand: (raised: boolean) => void;
  /** The last person who raised their hand (not you), until you leave. */
  lastHand: HandRaised | null;
  /** Whether the host locked the meeting to newcomers. */
  locked: boolean;
  /** The last thing a host or moderator did that concerns you (muted you, changed your role, locked the meeting). */
  lastModeration: ModerationNotice | null;
  /** Mute someone (host and moderators). Resolves to null once done, or why not. */
  muteParticipant: (id: ParticipantId) => Promise<ModerateError | null>;
  /** Lower someone's raised hand (host and moderators). */
  lowerHand: (id: ParticipantId) => Promise<ModerateError | null>;
  /** Remove someone from the meeting (host and moderators). */
  removeParticipant: (id: ParticipantId) => Promise<ModerateError | null>;
  /** Change someone's role, or hand them the host role (host only). */
  setRole: (id: ParticipantId, role: Role) => Promise<ModerateError | null>;
  /** Lock or unlock the meeting (host only). */
  lockRoom: (locked: boolean) => Promise<ModerateError | null>;
  /** Whether everyone asks to join (on), or only guests (off). */
  waitingRoom: boolean;
  /** Make everyone ask to join, or only guests (host only). */
  setWaitingRoom: (on: boolean) => Promise<ModerateError | null>;
  /** Who is asking to join, oldest first. Only the host and moderators are told; empty for everyone else. */
  waiting: WaitingPerson[];
  /** Let someone in from the waiting room (host and moderators). */
  admitParticipant: (id: string) => Promise<ModerateError | null>;
  /** Turn someone in the waiting room away (host and moderators). */
  denyParticipant: (id: string) => Promise<ModerateError | null>;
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

export function SocketContextProvider({ children }: { children: ReactNode }) {
  const media = useLocalMedia();
  const stream = media.stream;
  const [room, setRoom] = useState<RoomState>({ status: "idle" });
  const [serverOnline, setServerOnline] = useState(true);
  const [self, setSelf] = useState<Participant | null>(null);
  const [peers, setPeers] = useState<Participant[]>([]);
  /** Everyone else's media, by participant, as it arrives from the media server. */
  const [remoteStreams, setRemoteStreams] = useState<Map<ParticipantId, MediaStream>>(() => new Map());
  const [callState, setCallState] = useState<CallState | null>(null);
  const [callError, setCallError] = useState<string | null>(null);
  const [lastLeft, setLastLeft] = useState<Departure | null>(null);
  const [speaker, setSpeaker] = useState<ParticipantId | null>(null);
  const [endedRoom, setEndedRoom] = useState<RoomId | null>(null);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [reactions, setReactions] = useState<ReactionEvent[]>([]);
  const [lastHand, setLastHand] = useState<HandRaised | null>(null);
  const [locked, setLocked] = useState(false);
  const [lastModeration, setLastModeration] = useState<ModerationNotice | null>(null);
  const [waitingRoom, setWaitingRoomOn] = useState(false);
  const [waiting, setWaiting] = useState<WaitingPerson[]>([]);
  // Join tokens are fetched with the signed-in account, so the others see its name (or "Guest").
  const { callApi } = useAuth();
  // Someone who spoke and then left is nobody's active speaker any more.
  const activeSpeaker = speaker && (speaker === self?.id || peers.some((p) => p.id === speaker)) ? speaker : null;

  // Socket handlers are registered once, so they read the latest values through refs.
  const streamRef = useRef(stream);
  useEffect(() => {
    streamRef.current = stream;
  }, [stream]);
  const peersRef = useRef(peers);
  useEffect(() => {
    peersRef.current = peers;
  }, [peers]);
  const selfRef = useRef(self);
  useEffect(() => {
    selfRef.current = self;
  }, [self]);
  const setAudioRef = useRef(media.setAudioEnabled);
  useEffect(() => {
    setAudioRef.current = media.setAudioEnabled;
  }, [media.setAudioEnabled]);
  /** Our microphone and camera state, sent when joining and whenever it changes. */
  const mediaStateRef = useRef<MediaState>({ audio: media.audioEnabled, video: media.videoEnabled });
  /** The room we are in, set once the server confirms the join. */
  const roomRef = useRef<RoomId | null>(null);
  /** The room we are waiting to be let into, while we are in its waiting room. */
  const waitingRef = useRef<RoomId | null>(null);
  /** Our private token for that room, to keep our place if the connection to the server drops. */
  const resumeRef = useRef<{ roomId: RoomId; token: string } | null>(null);
  /** Increases on every join and leave, so a late reply to an earlier join is ignored. */
  const joinAttemptRef = useRef(0);
  /**
   * Our media through the server, and which participant we were when it started: a rejoin as the same
   * participant keeps it; a rejoin as someone new (the server restarted, or our place was lost) means
   * the server no longer has it, so it is set up again.
   */
  const sessionRef = useRef<{ selfId: ParticipantId; session: MediaSession } | null>(null);

  // Tell the room when we mute or turn the camera off. Before the join is confirmed there is no room
  // to tell; the join itself carries the state (and applyJoin catches a change made meanwhile).
  useEffect(() => {
    mediaStateRef.current = { audio: media.audioEnabled, video: media.videoEnabled };
    if (roomRef.current) getSocket().emit("updateMedia", mediaStateRef.current);
  }, [media.audioEnabled, media.videoEnabled]);

  const closeSession = useCallback(() => {
    sessionRef.current?.session.destroy();
    sessionRef.current = null;
    setRemoteStreams(new Map());
    setCallState(null);
    setCallError(null);
  }, []);

  /** Starts sending and receiving through the media server, replacing any earlier session. */
  const startSession = useCallback(
    (result: JoinSuccess, mediaStream: MediaStream) => {
      closeSession();
      const isCurrent = () => sessionRef.current?.session === session;
      const session = createMediaSession({
        socket: getSocket(),
        router: result.router,
        rtc: result.rtc,
        stream: mediaStream,
        onStreams: (streams) => {
          if (isCurrent()) setRemoteStreams(streams);
        },
        onStateChange: (state) => {
          if (isCurrent()) setCallState(state);
        },
        onError: (error) => {
          console.error("Call failed:", error, error.cause ?? "");
          if (isCurrent()) setCallError(error.message);
        },
      });
      sessionRef.current = { selfId: result.self.id, session };
      setCallState("connecting");
      void session.start(result.producers);
    },
    [closeSession],
  );

  // A new stream means a device was switched or replaced: send its tracks in the call in progress.
  useEffect(() => {
    if (stream) sessionRef.current?.session.replaceTracks(stream);
  }, [stream]);

  /**
   * Applies a successful join (or being let in from the waiting room): remembers the room, and connects
   * our media unless it still is.
   */
  const applyJoin = useCallback(
    (id: RoomId, result: JoinSuccess) => {
      waitingRef.current = null;
      roomRef.current = id;
      resumeRef.current = { roomId: id, token: result.resume };
      setRoom({ status: "joined", id });
      setSelf(result.self);
      setPeers(result.peers);
      setSpeaker(result.activeSpeaker);
      // On a rejoin this adds what was said while we were away. After a server restart the room's
      // history is gone there, but the messages we already have stay on this page.
      setChat((current) => mergeChat(current, result.chat));
      setLocked(result.locked);
      setWaitingRoomOn(result.waitingRoom);
      setWaiting(result.waiting);
      if (result.peers.length > 0) setLastLeft(null);
      // Muted or turned the camera off while the join was on its way.
      const { audio, video } = mediaStateRef.current;
      if (result.self.audio !== audio || result.self.video !== video)
        getSocket().emit("updateMedia", mediaStateRef.current);

      const current = sessionRef.current;
      // Back after a dropped connection with our place kept: our media never stopped. Catch up with
      // what the others started or stopped sending meanwhile, and take the fresh TURN credentials.
      if (current?.selfId === result.self.id && !current.session.incomplete) {
        current.session.sync(result.producers, result.rtc);
        return;
      }
      const mediaStream = streamRef.current;
      if (mediaStream) startSession(result, mediaStream);
    },
    [startSession],
  );

  /** Gets a join token for the room, then joins with it. Every join, and every rejoin, uses a fresh token. */
  const sendJoin = useCallback(
    async (id: RoomId, onFailure: (error: RoomError, limit?: number) => void) => {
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
            if (!result.ok) return onFailure(result.error, result.limit);
            if (result.ok === "waiting") {
              // The answer comes later, as admitted, denied or waitingReset.
              waitingRef.current = id;
              setRoom({ status: "waiting", id });
              return;
            }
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
      // Their microphone and camera follow as producerAdded.
      if (!roomRef.current) return;
      setPeers((current) => [...current.filter((p) => p.id !== participant.id), participant]);
      setLastLeft(null);
    };
    const onPeerLeft = ({ id, reason }: { id: ParticipantId; reason: LeaveReason }) => {
      sessionRef.current?.session.removeParticipant(id);
      const leaving = peersRef.current.find((p) => p.id === id);
      if (!leaving) return;
      setPeers((current) => current.filter((p) => p.id !== id));
      setLastLeft({ name: leaving.name, reason });
    };
    const onActiveSpeaker = ({ id }: { id: ParticipantId }) => {
      if (roomRef.current) setSpeaker(id);
    };
    const onParticipantUpdated = (participant: Participant) => {
      if (!roomRef.current) return;
      const before = peersRef.current.find((p) => p.id === participant.id);
      if (before && before.hand === null && participant.hand !== null) setLastHand({ name: participant.name });
      setPeers((current) => current.map((p) => (p.id === participant.id ? participant : p)));
    };
    const onProducerAdded = (producer: ProducerInfo) => {
      if (roomRef.current) sessionRef.current?.session.addProducer(producer);
    };
    const onConsumerClosed = ({ consumerId }: { consumerId: string }) => {
      sessionRef.current?.session.removeConsumer(consumerId);
    };
    const onChatMessage = (message: ChatMessage) => {
      if (roomRef.current) setChat((current) => mergeChat(current, [message]));
    };
    const onSelfUpdated = ({ self: updated, change }: { self: Participant; change: SelfChange }) => {
      if (!roomRef.current) return;
      setSelf(updated);
      if (change.kind === "muted") {
        // A rejoin repeats a mute; if our microphone is still off, there is nothing new to say.
        if (!mediaStateRef.current.audio) return;
        // Set now, not when the page next renders: a rejoin being handled right after this must not
        // send the old "microphone on" and undo the mute.
        mediaStateRef.current = { ...mediaStateRef.current, audio: false };
        setAudioRef.current(false);
      }
      setLastModeration({ text: selfChangeText(change, updated.role) });
    };
    const onRemoved = ({ by }: { by: string }) => {
      const id = roomRef.current;
      if (!id) return;
      // The server has taken us out of the room already; there is nothing to leave or rejoin.
      joinAttemptRef.current++;
      roomRef.current = null;
      resumeRef.current = null;
      closeSession();
      setSelf(null);
      setPeers([]);
      setChat([]);
      setReactions([]);
      setWaiting([]);
      setRoom({ status: "error", id, error: "removed", by });
    };
    const onWaitingRoomChanged = ({ on, by }: { on: boolean; by: string }) => {
      if (!roomRef.current) return;
      setWaitingRoomOn(on);
      // Only the host switches it, so the host is the one who just did.
      const who = selfRef.current?.role === "host" ? "You" : by;
      setLastModeration({ text: `${who} turned the waiting room ${on ? "on" : "off"}` });
    };
    const onWaitingList = ({ waiting: list }: { waiting: WaitingPerson[] }) => {
      if (roomRef.current) setWaiting(list);
    };
    const onAdmitted = (result: JoinSuccess) => {
      const id = waitingRef.current;
      if (id) applyJoin(id, result);
    };
    const onDenied = ({ by }: { by: string }) => {
      const id = waitingRef.current;
      if (!id) return;
      joinAttemptRef.current++;
      waitingRef.current = null;
      setRoom({ status: "error", id, error: "denied", by });
    };
    const onRoomLocked = ({ locked: isLocked, by }: { locked: boolean; by: string }) => {
      if (!roomRef.current) return;
      setLocked(isLocked);
      // Only the host locks, so the host is the one who just did it.
      const who = selfRef.current?.role === "host" ? "You" : by;
      setLastModeration({ text: `${who} ${isLocked ? "locked" : "unlocked"} the meeting` });
    };
    const onReaction = (reaction: ReactionEvent) => {
      if (!roomRef.current) return;
      setReactions((current) => [...current, reaction]);
      setTimeout(() => setReactions((current) => current.filter((r) => r.id !== reaction.id)), REACTION_SHOW_MS);
    };
    // After a dropped connection to the server, Socket.IO reconnects on its own: rejoin the room with a
    // fresh join token and our resume token, so we keep our place. Media goes over its own connections
    // to the media server and keeps running meanwhile. Someone who was waiting to be let in asks again
    // (a waiting place belongs to the connection, so they go to the back), as they do when everyone in
    // the meeting left while they waited (waitingReset).
    const rejoin = () => {
      clearTimeout(retryTimer);
      const id = roomRef.current ?? waitingRef.current;
      if (!id || !s.connected) return;
      void sendJoin(id, (error, limit) => {
        if ((roomRef.current ?? waitingRef.current) !== id) return;
        if (error === "offline" || error === "rate-limited" || error === "too-fast") {
          retryTimer = setTimeout(rejoin, REJOIN_RETRY_MS);
          return;
        }
        // Our place was given away (we were gone too long and the room filled up), or the meeting is gone.
        roomRef.current = null;
        waitingRef.current = null;
        closeSession();
        setChat([]);
        setWaiting([]);
        setRoom({ status: "error", id, error, limit });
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
      if (roomRef.current || waitingRef.current) s.emit("leaveRoom");
    };

    s.on("peerJoined", onPeerJoined);
    s.on("peerLeft", onPeerLeft);
    s.on("participantUpdated", onParticipantUpdated);
    s.on("producerAdded", onProducerAdded);
    s.on("consumerClosed", onConsumerClosed);
    s.on("activeSpeaker", onActiveSpeaker);
    s.on("chatMessage", onChatMessage);
    s.on("reaction", onReaction);
    s.on("selfUpdated", onSelfUpdated);
    s.on("removed", onRemoved);
    s.on("roomLocked", onRoomLocked);
    s.on("waitingRoomChanged", onWaitingRoomChanged);
    s.on("waitingList", onWaitingList);
    s.on("admitted", onAdmitted);
    s.on("denied", onDenied);
    s.on("waitingReset", rejoin);
    s.on("connect", onConnect);
    s.on("disconnect", onDisconnect);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      clearTimeout(retryTimer);
      s.off("peerJoined", onPeerJoined);
      s.off("peerLeft", onPeerLeft);
      s.off("participantUpdated", onParticipantUpdated);
      s.off("producerAdded", onProducerAdded);
      s.off("consumerClosed", onConsumerClosed);
      s.off("activeSpeaker", onActiveSpeaker);
      s.off("chatMessage", onChatMessage);
      s.off("reaction", onReaction);
      s.off("selfUpdated", onSelfUpdated);
      s.off("removed", onRemoved);
      s.off("roomLocked", onRoomLocked);
      s.off("waitingRoomChanged", onWaitingRoomChanged);
      s.off("waitingList", onWaitingList);
      s.off("admitted", onAdmitted);
      s.off("denied", onDenied);
      s.off("waitingReset", rejoin);
      s.off("connect", onConnect);
      s.off("disconnect", onDisconnect);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [applyJoin, closeSession, sendJoin]);

  const joinRoom = useCallback(
    (id: RoomId) => {
      joinAttemptRef.current++;
      setRoom({ status: "joining", id });
      setLastLeft(null);
      void sendJoin(id, (error, limit) => setRoom({ status: "error", id, error, limit }));
    },
    [sendJoin],
  );

  const leaveRoom = useCallback(() => {
    joinAttemptRef.current++;
    roomRef.current = null;
    waitingRef.current = null;
    resumeRef.current = null;
    closeSession();
    getSocket().emit("leaveRoom");
    setSelf(null);
    setPeers([]);
    setSpeaker(null);
    setLastLeft(null);
    setChat([]);
    setReactions([]);
    setLastHand(null);
    setLocked(false);
    setWaitingRoomOn(false);
    setWaiting([]);
    setLastModeration(null);
    setRoom({ status: "idle" });
  }, [closeSession]);

  /** Sends a moderation request; on success, takes our own state from the reply (handing over host changes it). */
  const moderate = useCallback(
    <
      E extends
        | "muteParticipant"
        | "lowerHand"
        | "removeParticipant"
        | "setRole"
        | "lockRoom"
        | "setWaitingRoom"
        | "admitParticipant"
        | "denyParticipant",
    >(
      event: E,
      payload: Parameters<ClientToServerEvents[E]>[0],
    ) => {
      const s = getSocket();
      const roomId = roomRef.current;
      if (!roomId || !s.connected) return Promise.resolve<ModerateError | null>("offline");
      return new Promise<ModerateError | null>((resolve) => {
        const done = (err: Error | null, reply: ModerationReply) => {
          if (err) return resolve("offline");
          if (!reply.ok) return resolve(reply.error);
          if (roomRef.current === roomId) setSelf(reply.self);
          resolve(null);
        };
        // The events share one payload-and-reply shape; TypeScript cannot follow that through a union.
        (s.timeout(CHAT_TIMEOUT_MS).emit as (e: E, p: typeof payload, ack: typeof done) => void)(event, payload, done);
      });
    },
    [],
  );
  const muteParticipant = useCallback((id: ParticipantId) => moderate("muteParticipant", { id }), [moderate]);
  const lowerHand = useCallback((id: ParticipantId) => moderate("lowerHand", { id }), [moderate]);
  const removeParticipant = useCallback((id: ParticipantId) => moderate("removeParticipant", { id }), [moderate]);
  const setRole = useCallback((id: ParticipantId, role: Role) => moderate("setRole", { id, role }), [moderate]);
  const lockRoom = useCallback((isLocked: boolean) => moderate("lockRoom", { locked: isLocked }), [moderate]);
  const setWaitingRoom = useCallback((on: boolean) => moderate("setWaitingRoom", { on }), [moderate]);
  const admitParticipant = useCallback((id: string) => moderate("admitParticipant", { id }), [moderate]);
  const denyParticipant = useCallback((id: string) => moderate("denyParticipant", { id }), [moderate]);

  const react = useCallback((emoji: Reaction) => {
    const s = getSocket();
    if (!roomRef.current || !s.connected) return Promise.resolve<SendReactionError | null>("offline");
    return new Promise<SendReactionError | null>((resolve) => {
      s.timeout(CHAT_TIMEOUT_MS).emit("react", { emoji }, (err, reply) =>
        resolve(err ? "offline" : reply.ok ? null : reply.error),
      );
    });
  }, []);

  const raiseHand = useCallback((raised: boolean) => {
    const roomId = roomRef.current;
    if (!roomId) return;
    // Shown at once; the server's reply then gives the time it went up, by its clock. Refused (raising
    // it too often), it goes back down.
    setSelf((current) => current && { ...current, hand: raised ? (current.hand ?? Date.now()) : null });
    getSocket().emit("raiseHand", { raised }, (reply) => {
      if (roomRef.current !== roomId) return;
      if (reply.ok) setSelf(reply.self);
      else if (reply.error === "too-fast") setSelf((current) => current && { ...current, hand: null });
    });
  }, []);

  const sendChat = useCallback((text: string) => {
    const s = getSocket();
    if (!roomRef.current || !s.connected) return Promise.resolve<SendChatError | null>("offline");
    const roomId = roomRef.current;
    return new Promise<SendChatError | null>((resolve) => {
      s.timeout(CHAT_TIMEOUT_MS).emit("sendChat", { text }, (err, reply) => {
        if (err) return resolve("offline");
        if (!reply.ok) return resolve(reply.error);
        // Usually here already as chatMessage; the reply covers a broadcast that was missed.
        if (roomRef.current === roomId) setChat((current) => mergeChat(current, [reply.message]));
        resolve(null);
      });
    });
  }, []);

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
        remoteStreams,
        activeSpeaker,
        callState,
        callError,
        lastLeft,
        endedRoom,
        chat,
        sendChat,
        reactions,
        react,
        raiseHand,
        lastHand,
        locked,
        lastModeration,
        muteParticipant,
        lowerHand,
        removeParticipant,
        setRole,
        lockRoom,
        waitingRoom,
        setWaitingRoom,
        waiting,
        admitParticipant,
        denyParticipant,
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
