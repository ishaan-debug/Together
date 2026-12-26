"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { io, type Socket } from "socket.io-client";
import type {
  ChatError,
  ChatMessage,
  ClientToServerEvents,
  FileError,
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
  RecordingError,
  RecordingState,
  Role,
  RoomId,
  SelfChange,
  ServerToClientEvents,
  WaitingPerson,
} from "@together/shared";

import { useAuth } from "@/contexts/AuthContext";
import { useBackgroundBlur, type BlurStatus } from "@/hooks/useBackgroundBlur";
import { useLocalMedia, type LocalMedia } from "@/hooks/useLocalMedia";
import { useMeetingNotes, type MeetingNotes } from "@/hooks/useMeetingNotes";
import { postUploadForm } from "@/lib/upload";
import { fetchJoinTicket } from "@/lib/api";
import { SERVER_URL } from "@/lib/config";
import {
  createMediaSession,
  layerForHeight,
  type CallState,
  type MediaSession,
  type VideoQuality,
} from "@/lib/mediaSession";

type SignalingSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

/** For values that never change while the page is open. */
const noChanges = () => () => {};

const JOIN_TIMEOUT_MS = 10000;
const CHAT_TIMEOUT_MS = 10000;
const RECORDING_TIMEOUT_MS = 15000;
/** How long a reaction stays on screen (the tile's animation lasts as long). */
export const REACTION_SHOW_MS = 4000;
// After a reconnect, if rejoining fails because the server is busy or unreachable, try again this soon.
const REJOIN_RETRY_MS = 3000;
// Cut off from the server this long while in a meeting: ask for a new ticket, in case that server
// stopped and the meeting is being moved to another.
const SERVER_LOST_MS = 8000;

// One connection per tab, created on first use in the browser (never during static rendering), to the
// server holding the meeting (each join ticket names it; before the first, the default server).
// Socket.IO reconnects by itself after a drop; the provider then rejoins the room (see onConnect).
// A new connection is not opened until the provider has put its listeners on it, so nothing is missed.
let socket: SignalingSocket | null = null;
let socketUrl = SERVER_URL;
/** Connections that have connected before: only reconnects need a rejoin (a first join is already queued). */
const connectedBefore = new WeakSet<SignalingSocket>();

function openSocket(url: string) {
  const s: SignalingSocket = io(url, { autoConnect: false });
  // The server turned the connection away (too many from this network address). Socket.IO does not
  // try again by itself after that, so wait and try again.
  s.on("connect_error", () => {
    if (!s.active) setTimeout(() => socket === s && s.connect(), REJOIN_RETRY_MS);
  });
  return s;
}

function getSocket() {
  socket ??= openSocket(socketUrl);
  return socket;
}

/**
 * Moves to another server's connection, leaving the old one. True if it changed: the provider must
 * then listen on the new one, which connects once it does.
 */
function switchServer(url: string): boolean {
  if (url === socketUrl && socket) return false;
  const old = socket;
  socketUrl = url;
  socket = openSocket(url);
  if (old) {
    // Whatever meeting we were in there, we are not any more. (If that server stopped, this goes nowhere.)
    if (old.connected) old.emit("leaveRoom");
    old.disconnect();
  }
  return true;
}

/**
 * Why joining failed: the server's JoinError, or before that, while asking for a join token:
 * "not-found" (no such meeting), "rate-limited" (too many attempts), "offline" (no answer). Or, after
 * waiting to be let in: "denied" (a host or moderator turned you away). "moved" is handled by asking
 * again, so the page never shows it.
 */
export type RoomError = Exclude<JoinError, "moved"> | "not-found" | "rate-limited" | "offline" | "denied";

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
  if (change.kind === "share-stopped") return `${by ?? "Someone"} stopped your presentation`;
  if (change.kind === "share-taken") return `${by ?? "Someone else"} is presenting now, so yours stopped`;
  const now = role === "host" ? "the host" : role === "moderator" ? "a moderator" : "a participant";
  return by ? `${by} made you ${now}` : `You're now ${now}`;
}

/** Why a reaction was not sent: the server's ReactionError, or "offline". */
export type SendReactionError = ReactionError | "offline";

/** Why a chat message was not sent: the server's ChatError, or "offline" (no answer from the server). */
export type SendChatError = ChatError | "offline";

/** Why a file was not shared: the server's answer, "upload-failed" (the storage refused it), or "offline". */
export type ShareFileError = FileError | ChatError | "offline" | "upload-failed";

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
  /**
   * Your camera and microphone as the call uses them (media.stream, with the camera blurred while blur
   * is on); null until the camera is ready.
   */
  stream: MediaStream | null;
  /** Whether you asked for background blur, and how it is going. */
  blur: boolean;
  blurStatus: BlurStatus;
  setBlur: (on: boolean) => void;
  /** Whether this browser can blur the background at all. */
  canBlur: boolean;
  room: RoomState;
  /** False while the connection to the signaling server is down. A call in progress keeps going. */
  serverOnline: boolean;
  /** You, as the others in the room see you (name from your account, or "Guest"); null outside a room. */
  self: Participant | null;
  /** Everyone else in the room, kept up to date by the server: names, microphone and camera, connection. */
  peers: Participant[];
  /** Everyone else's media, by participant ID, once it arrives; the room page shows each in a tile. */
  remoteStreams: Map<ParticipantId, MediaStream>;
  /** Screens being shared by others, by presenter (one at a time), once they arrive. */
  remoteScreens: Map<ParticipantId, MediaStream>;
  /** The screen you are sharing, while you are; shown to you as a placeholder, not played back. */
  screen: MediaStream | null;
  /** Whether this browser can share its screen (phones and tablets can't). */
  canShareScreen: boolean;
  /** Pick a screen, window or tab and share it, taking over from anyone presenting. Resolves to why not, or null. */
  startShare: () => Promise<string | null>;
  /** Stop sharing your screen. */
  stopShare: () => void;
  /** Stop someone else's share (host and moderators). */
  stopShareOf: (id: ParticipantId) => Promise<ModerateError | null>;
  /** People whose video isn't reaching you because your connection can't carry it (audio only aside). */
  videoPaused: Set<ParticipantId>;
  /** Whether you receive no one's camera, to save bandwidth (screens and everyone's sound still come). */
  audioOnly: boolean;
  setAudioOnly: (on: boolean) => void;
  /** How tall the tiles are now (CSS pixels), so each camera is received in the size that suits it. */
  setTileHeight: (height: number) => void;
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
  /** The recording going on in the meeting, if any (everyone sees it). */
  recording: RecordingState | null;
  /** Whether this server can record meetings; only the host may. */
  canRecord: boolean;
  /** Host only: start (true) or stop (false) recording. */
  record: (on: boolean) => Promise<RecordingError | "offline" | null>;
  /** Whether files can be shared in this meeting, and how large (null: not on this server). */
  files: { maxBytes: number } | null;
  /** Uploads a file and posts it to the chat with `text`. `onProgress` gets 0–1 while it uploads. */
  shareFile: (file: File, text: string, onProgress?: (fraction: number) => void) => Promise<ShareFileError | null>;
  /** Downloads a file shared in the meeting. */
  downloadFile: (fileId: string) => Promise<FileError | "offline" | null>;
  /** The meeting's shared notes. */
  notes: MeetingNotes;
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
  const { stream, blur, setBlur, blurStatus, canBlur } = useBackgroundBlur(media.stream, media.videoEnabled);
  const [room, setRoom] = useState<RoomState>({ status: "idle" });
  const [serverOnline, setServerOnline] = useState(true);
  /** Changes when the page moves to another server's connection, so the listeners move with it. */
  const [socketVersion, setSocketVersion] = useState(0);
  const [self, setSelf] = useState<Participant | null>(null);
  const [peers, setPeers] = useState<Participant[]>([]);
  /** Everyone else's media, by participant, as it arrives from the media server. */
  const [remoteStreams, setRemoteStreams] = useState<Map<ParticipantId, MediaStream>>(() => new Map());
  const [remoteScreens, setRemoteScreens] = useState<Map<ParticipantId, MediaStream>>(() => new Map());
  const [screen, setScreen] = useState<MediaStream | null>(null);
  const [videoPaused, setVideoPaused] = useState<Set<ParticipantId>>(() => new Set());
  const [audioOnly, setAudioOnlyState] = useState(false);
  /** What we ask of the cameras we receive; a new call starts with it too. */
  const qualityRef = useRef<VideoQuality>({ layer: 1, audioOnly: false });
  const screenRef = useRef<MediaStream | null>(null);
  const [callState, setCallState] = useState<CallState | null>(null);
  const [callError, setCallError] = useState<string | null>(null);
  const [lastLeft, setLastLeft] = useState<Departure | null>(null);
  const [speaker, setSpeaker] = useState<ParticipantId | null>(null);
  const [endedRoom, setEndedRoom] = useState<RoomId | null>(null);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [files, setFiles] = useState<{ maxBytes: number } | null>(null);
  const [recording, setRecording] = useState<RecordingState | null>(null);
  const [canRecord, setCanRecord] = useState(false);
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
  const notesSync = useMeetingNotes(getSocket, socketVersion, roomRef);
  const { joined: notesJoined, cleared: notesCleared } = notesSync;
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

  /** Ends our screen capture (the browser's "sharing" indicator goes); the session is told separately. */
  const endCapture = useCallback(() => {
    for (const track of screenRef.current?.getTracks() ?? []) track.stop();
    screenRef.current = null;
    setScreen(null);
  }, []);

  const closeSession = useCallback(() => {
    sessionRef.current?.session.destroy();
    sessionRef.current = null;
    // A share belongs to the call: a new call (another server, or leaving) does not carry it over.
    endCapture();
    setRemoteStreams(new Map());
    setRemoteScreens(new Map());
    setVideoPaused(new Set());
    setCallState(null);
    setCallError(null);
  }, [endCapture]);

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
        onStreams: (streams, screens) => {
          if (!isCurrent()) return;
          setRemoteStreams(streams);
          setRemoteScreens(screens);
        },
        onStateChange: (state) => {
          if (isCurrent()) setCallState(state);
        },
        onVideoPaused: (people) => {
          if (isCurrent()) setVideoPaused(people);
        },
        quality: qualityRef.current,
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
      const sameRoom = roomRef.current === id;
      roomRef.current = id;
      resumeRef.current = { roomId: id, token: result.resume };
      setRoom({ status: "joined", id });
      setSelf(result.self);
      setPeers(result.peers);
      setSpeaker(result.activeSpeaker);
      // On a rejoin this adds what was said while we were away. After a server restart the room's
      // history is gone there, but the messages we already have stay on this page.
      setChat((current) => mergeChat(current, result.chat));
      setFiles(result.files);
      setCanRecord(result.canRecord);
      setRecording(result.recording);
      // Everyone who joins while it records is told, not only those there when it started.
      if (result.recording && !sameRoom) setLastModeration({ text: "This meeting is being recorded" });
      notesJoined(result.notes, sameRoom);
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
    [startSession, notesJoined],
  );

  /** Gets a join token for the room, then joins with it. Every join, and every rejoin, uses a fresh token. */
  const sendJoin = useCallback(
    async (id: RoomId, onFailure: (error: RoomError, limit?: number) => void) => {
      const attempt = joinAttemptRef.current;
      // A second try, if the meeting moved to another server between the ticket and the join.
      const tryJoin = async (moved: boolean): Promise<void> => {
        const ticket = await fetchJoinTicket(callApi, id);
        // Left, or started another join, while the token was on its way.
        if (attempt !== joinAttemptRef.current) return;
        if (!ticket.ok) {
          const { error } = ticket.error;
          return onFailure(
            error === "meeting-not-found" ? "not-found" : error === "too-many-attempts" ? "rate-limited" : "offline",
          );
        }
        // The meeting is on another server (or this page's server stopped and it moved): go there. A
        // resume token only means something to the server that gave it.
        if (switchServer(ticket.data.server)) {
          resumeRef.current = null;
          setSocketVersion((v) => v + 1);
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
              // It moved between the ticket and the join: a new ticket names its server. Once only.
              if (!result.ok && result.error === "moved" && !moved) return void tryJoin(true);
              if (!result.ok) return onFailure(result.error === "moved" ? "offline" : result.error, result.limit);
              if (result.ok === "waiting") {
                // The answer comes later, as admitted, denied or waitingReset.
                waitingRef.current = id;
                setRoom({ status: "waiting", id });
                return;
              }
              applyJoin(id, result);
            },
          );
      };
      await tryJoin(false);
    },
    [applyJoin, callApi],
  );

  useEffect(() => {
    const s = getSocket();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let lostTimer: ReturnType<typeof setTimeout> | undefined;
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
      // About us: the server's view of our connection changed.
      if (participant.id === selfRef.current?.id) return setSelf(participant);
      const before = peersRef.current.find((p) => p.id === participant.id);
      if (before && before.hand === null && participant.hand !== null) setLastHand({ name: participant.name });
      setPeers((current) => current.map((p) => (p.id === participant.id ? participant : p)));
    };
    const onProducerAdded = (producer: ProducerInfo) => {
      if (roomRef.current) sessionRef.current?.session.addProducer(producer);
    };
    const onConsumerLayers = ({ consumerId, layer }: { consumerId: string; layer: number | null }) => {
      sessionRef.current?.session.layersChanged(consumerId, layer);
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
      // The server has closed our share already: stop capturing.
      if (change.kind === "share-stopped" || change.kind === "share-taken") {
        sessionRef.current?.session.stopShare(false);
        endCapture();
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
      setFiles(null);
      setRecording(null);
      notesCleared();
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
    const onRecordingChanged = ({ recording: now, by }: { recording: RecordingState | null; by: string | null }) => {
      if (!roomRef.current) return;
      setRecording(now);
      const who = by === null ? null : by === selfRef.current?.name && selfRef.current?.role === "host" ? "You" : by;
      setLastModeration({
        text: now
          ? `${who ?? "The host"} started recording this meeting`
          : who
            ? `${who} stopped recording`
            : "Recording stopped (it reached the longest a recording can be)",
      });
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
        setFiles(null);
        setRecording(null);
        notesCleared();
        setWaiting([]);
        setRoom({ status: "error", id, error, limit });
      });
    };
    const onConnect = () => {
      clearTimeout(lostTimer);
      setServerOnline(true);
      if (connectedBefore.has(s)) rejoin();
      connectedBefore.add(s);
    };
    // Still cut off after a while: the server may have stopped, and its meetings move to another one
    // once it is missed. Ask for a ticket again, which names wherever the meeting is now.
    const recover = () => {
      const id = roomRef.current ?? waitingRef.current;
      if (!id || s.connected || s !== getSocket()) return;
      void sendJoin(id, (error, limit) => {
        if ((roomRef.current ?? waitingRef.current) !== id) return;
        if (error === "offline" || error === "rate-limited" || error === "too-fast") {
          lostTimer = setTimeout(recover, REJOIN_RETRY_MS);
          return;
        }
        roomRef.current = null;
        waitingRef.current = null;
        closeSession();
        setChat([]);
        setFiles(null);
        setRecording(null);
        notesCleared();
        setWaiting([]);
        setRoom({ status: "error", id, error, limit });
      });
    };
    const onDisconnect = () => {
      setServerOnline(false);
      clearTimeout(lostTimer);
      lostTimer = setTimeout(recover, SERVER_LOST_MS);
    };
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
    s.on("consumerLayers", onConsumerLayers);
    s.on("activeSpeaker", onActiveSpeaker);
    s.on("chatMessage", onChatMessage);
    s.on("reaction", onReaction);
    s.on("selfUpdated", onSelfUpdated);
    s.on("removed", onRemoved);
    s.on("roomLocked", onRoomLocked);
    s.on("recordingChanged", onRecordingChanged);
    s.on("waitingRoomChanged", onWaitingRoomChanged);
    s.on("waitingList", onWaitingList);
    s.on("admitted", onAdmitted);
    s.on("denied", onDenied);
    s.on("waitingReset", rejoin);
    s.on("connect", onConnect);
    s.on("disconnect", onDisconnect);
    window.addEventListener("pagehide", onPageHide);
    // Listening now: a new connection may open. (A page moving servers is already offline until it does.)
    if (!s.active) s.connect();
    else setServerOnline(s.connected);
    return () => {
      clearTimeout(retryTimer);
      clearTimeout(lostTimer);
      s.off("peerJoined", onPeerJoined);
      s.off("peerLeft", onPeerLeft);
      s.off("participantUpdated", onParticipantUpdated);
      s.off("producerAdded", onProducerAdded);
      s.off("consumerClosed", onConsumerClosed);
      s.off("consumerLayers", onConsumerLayers);
      s.off("activeSpeaker", onActiveSpeaker);
      s.off("chatMessage", onChatMessage);
      s.off("reaction", onReaction);
      s.off("selfUpdated", onSelfUpdated);
      s.off("removed", onRemoved);
      s.off("roomLocked", onRoomLocked);
      s.off("recordingChanged", onRecordingChanged);
      s.off("waitingRoomChanged", onWaitingRoomChanged);
      s.off("waitingList", onWaitingList);
      s.off("admitted", onAdmitted);
      s.off("denied", onDenied);
      s.off("waitingReset", rejoin);
      s.off("connect", onConnect);
      s.off("disconnect", onDisconnect);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [applyJoin, closeSession, endCapture, sendJoin, socketVersion, notesCleared]);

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
    setFiles(null);
    setRecording(null);
    notesCleared();
    setReactions([]);
    setLastHand(null);
    setLocked(false);
    setWaitingRoomOn(false);
    setWaiting([]);
    setLastModeration(null);
    setRoom({ status: "idle" });
  }, [closeSession, notesCleared]);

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
        | "denyParticipant"
        | "stopShare",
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
  const stopShareOf = useCallback((id: ParticipantId) => moderate("stopShare", { id }), [moderate]);

  /** Host only: starts or stops recording. Everyone, us included, hears of it as recordingChanged. */
  const record = useCallback((on: boolean) => {
    const s = getSocket();
    if (!roomRef.current || !s.connected) return Promise.resolve<RecordingError | "offline" | null>("offline");
    return new Promise<RecordingError | "offline" | null>((resolve) => {
      // Starting waits for the database, so it may take a moment longer than other requests.
      s.timeout(RECORDING_TIMEOUT_MS).emit(on ? "startRecording" : "stopRecording", {}, (err, reply) =>
        resolve(err ? "offline" : reply.ok ? null : reply.error),
      );
    });
  }, []);

  const applyQuality = useCallback((next: VideoQuality) => {
    const current = qualityRef.current;
    if (next.layer === current.layer && next.audioOnly === current.audioOnly) return;
    qualityRef.current = next;
    sessionRef.current?.session.setVideoQuality(next);
  }, []);
  const setAudioOnly = useCallback(
    (on: boolean) => {
      setAudioOnlyState(on);
      applyQuality({ ...qualityRef.current, audioOnly: on });
    },
    [applyQuality],
  );
  const setTileHeight = useCallback(
    (height: number) => applyQuality({ ...qualityRef.current, layer: layerForHeight(height) }),
    [applyQuality],
  );

  const stopShare = useCallback(() => {
    sessionRef.current?.session.stopShare(true);
    endCapture();
  }, [endCapture]);

  const startShare = useCallback(async (): Promise<string | null> => {
    const session = sessionRef.current?.session;
    if (!roomRef.current || !session) return "You're not in a call right now.";
    let capture: MediaStream;
    try {
      // Chrome and Edge offer to share a tab's sound too; other browsers share the picture only.
      capture = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    } catch (error) {
      // Cancelled in the browser's picker: nothing to say.
      if (error instanceof DOMException && error.name === "NotAllowedError") return null;
      console.warn("Could not capture the screen:", error);
      return "Your browser couldn't share the screen.";
    }
    // Left the call, or the call was replaced, while the picker was open.
    if (sessionRef.current?.session !== session) {
      for (const track of capture.getTracks()) track.stop();
      return null;
    }
    const [video] = capture.getVideoTracks();
    // Text and lines stay sharp: lower the frame rate rather than the resolution when bandwidth is short.
    if (video) video.contentHint = "detail";
    // The browser's own "Stop sharing" button ends the track.
    video?.addEventListener("ended", () => {
      if (screenRef.current === capture) stopShare();
    });
    const previous = screenRef.current;
    screenRef.current = capture;
    setScreen(capture);
    for (const track of previous?.getTracks() ?? []) track.stop();
    try {
      await session.shareScreen(capture);
      return null;
    } catch (error) {
      console.warn("Could not share the screen:", error);
      if (screenRef.current === capture) stopShare();
      return "Couldn't start sharing. Try again.";
    }
  }, [stopShare]);

  // getDisplayMedia exists only where screens can be shared (desktop browsers). False while rendering
  // on the server, so the first render in the browser matches it.
  const canShareScreen = useSyncExternalStore(
    noChanges,
    () => typeof navigator.mediaDevices?.getDisplayMedia === "function",
    () => false,
  );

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

  const shareFile = useCallback(
    async (file: File, text: string, onProgress?: (fraction: number) => void): Promise<ShareFileError | null> => {
      const s = getSocket();
      const roomId = roomRef.current;
      if (!roomId || !s.connected) return "offline";
      const asked = await s
        .timeout(CHAT_TIMEOUT_MS)
        .emitWithAck("requestUpload", { name: file.name, size: file.size, type: file.type })
        .catch(() => null);
      if (!asked) return "offline";
      if (!asked.ok) return asked.error;
      if (!(await postUploadForm(asked.form, file, onProgress))) return "upload-failed";
      const shared = await s
        .timeout(CHAT_TIMEOUT_MS)
        .emitWithAck("shareFile", { fileId: asked.fileId, text })
        .catch(() => null);
      if (!shared) return "offline";
      if (!shared.ok) return shared.error;
      if (roomRef.current === roomId) setChat((current) => mergeChat(current, [shared.message]));
      return null;
    },
    [],
  );

  const downloadFile = useCallback(async (fileId: string) => {
    const s = getSocket();
    if (!roomRef.current || !s.connected) return "offline" as const;
    const reply = await s
      .timeout(CHAT_TIMEOUT_MS)
      .emitWithAck("fileLink", { fileId })
      .catch(() => null);
    if (!reply) return "offline" as const;
    if (!reply.ok) return reply.error;
    // The link answers "download this" (Content-Disposition: attachment), so the page stays put.
    const link = document.createElement("a");
    link.href = reply.url;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
    return null;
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
        blur,
        blurStatus,
        setBlur,
        canBlur,
        room,
        serverOnline,
        self,
        peers,
        remoteStreams,
        remoteScreens,
        screen,
        canShareScreen,
        startShare,
        stopShare,
        stopShareOf,
        videoPaused,
        audioOnly,
        setAudioOnly,
        setTileHeight,
        activeSpeaker,
        callState,
        callError,
        lastLeft,
        endedRoom,
        chat,
        sendChat,
        files,
        recording,
        canRecord,
        record,
        shareFile,
        downloadFile,
        notes: {
          notes: notesSync.notes,
          setNotes: notesSync.setNotes,
          status: notesSync.status,
          lastEditor: notesSync.lastEditor,
        },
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
