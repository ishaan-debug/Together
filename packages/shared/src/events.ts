// Socket.IO event contract shared by apps/signaling and apps/web.

import type { Reaction, RoomId } from "./index.js";

// cleanChatText and CHAT_MESSAGE_MAX_LENGTH (in index.ts) set what a chat message may contain.

/**
 * Someone's identity in a room, made by the server. Unlike a socket ID it survives a reconnect: a
 * client that comes back within the grace period gets the same one (see JoinResult.resume).
 */
export type ParticipantId = string;

/**
 * What someone may do in a meeting. The host runs it: everything a moderator can do, plus making others
 * moderator or host, and locking the meeting. A moderator can mute participants, lower their hands and
 * remove them. A participant acts only on themselves. While anyone is in a meeting, exactly one of them
 * is host (apps/signaling/src/roles.ts says who).
 */
export type Role = "host" | "moderator" | "participant";

/** Whether someone's microphone and camera are on. Sent by their browser; shown to everyone else. */
export type MediaState = { audio: boolean; video: boolean };

/**
 * Someone in a room, as the server sees them. The name comes from their join token: the account's
 * name when signed in, otherwise "Guest".
 */
export type Participant = {
  id: ParticipantId;
  name: string;
  /** True when they joined without an account. */
  guest: boolean;
  /** "reconnecting" while their connection to the server is down and their place is kept for them. */
  connection: "connected" | "reconnecting";
  /**
   * When they raised their hand (milliseconds since 1970, the server's clock), so raised hands can be
   * listed in the order they went up; null while their hand is down.
   */
  hand: number | null;
  role: Role;
  /** True while they are sharing their screen. One person at a time: a new share takes over. */
  presenting: boolean;
  /** How well their connection carries the call, from the media server's view (see NetworkQuality). */
  network: NetworkQuality;
} & MediaState;

/**
 * How well someone's connection carries the call, judged by the media server from what it receives
 * from them and what it manages to send them (mediasoup's scores, 0–10, the worse of the two):
 * "good" (7 and up), "weak" (4–6: video may drop to a smaller size), "poor" (below 4: expect gaps).
 */
export type NetworkQuality = "good" | "weak" | "poor";

/**
 * "invalid-room": not a meeting code. "room-full": no place left. "invalid-token": the join token is
 * missing, forged, expired, or for another room; get a new one from POST /meetings/:code/join.
 * "locked": the host locked the meeting to newcomers. "removed": this account was removed from the
 * meeting and may not come back while it lasts (guests cannot be told apart, so this is accounts only).
 * "waiting-full": too many people are already waiting to be let in (WAITING_ROOM_LIMIT).
 * "server-full": the server holds as many people as it can (MAX_SERVER_USERS, across all meetings).
 * "too-fast": this connection asked to join too many times in a short while; wait and try again.
 * "moved": another server holds this meeting; get a new join ticket, which names it, and join there.
 */
export type JoinError =
  | "invalid-room"
  | "room-full"
  | "invalid-token"
  | "locked"
  | "removed"
  | "waiting-full"
  | "server-full"
  | "too-fast"
  | "moved";

/**
 * "left": they hung up or closed the meeting page. "disconnected": their connection to the server
 * dropped. "removed": a host or moderator removed them.
 */
export type LeaveReason = "left" | "disconnected" | "removed";

/** A STUN or TURN server, in the shape the browser's RTCPeerConnection expects. */
export type IceServer = { urls: string | string[]; username?: string; credential?: string };

/**
 * How the browser should reach the media server. TURN credentials in it are made for this connection
 * and expire, so it is sent with every successful join rather than built into the web app.
 */
export type RtcConfig = {
  iceServers: IceServer[];
  /** "relay" sends everything through TURN, e.g. to test the relay or hide users' IP addresses. */
  iceTransportPolicy: "all" | "relay";
};

// --- Media through the server (SFU) ---------------------------------------------------------------
//
// Each browser sends its microphone and camera to the media server once (a "producer" each, on its
// send transport), and receives everyone else's from it (a "consumer" per producer, on its receive
// transport). The objects below are mediasoup's own descriptions of codecs, network addresses and
// encryption keys. They pass through as JSON; mediasoup checks them on each side.

/** One of mediasoup's parameter objects (RTP capabilities, ICE or DTLS parameters, RTP parameters). */
export type MediasoupObject = Record<string, unknown>;

export type MediaKind = "audio" | "video";

/**
 * What a producer carries: your microphone ("mic") and camera ("camera"), or a shared screen
 * ("screen") and, when the browser offers it, the shared tab's sound ("screen-audio").
 */
export type MediaSource = "mic" | "camera" | "screen" | "screen-audio";

/** "send" carries your microphone and camera to the server; "recv" carries everyone else's to you. */
export type TransportDirection = "send" | "recv";

/** What the browser needs to connect one transport to the media server. */
export type TransportInfo = {
  id: string;
  iceParameters: MediasoupObject;
  iceCandidates: MediasoupObject[];
  dtlsParameters: MediasoupObject;
};

/** Someone's microphone, camera or shared screen, as sent to the media server. */
export type ProducerInfo = { id: string; participantId: ParticipantId; kind: MediaKind; source: MediaSource };

/** Your copy of someone's microphone, camera or screen, created by the server for your receive transport. */
export type ConsumerInfo = {
  id: string;
  producerId: string;
  participantId: ParticipantId;
  kind: MediaKind;
  source: MediaSource;
  rtpParameters: MediasoupObject;
};

/**
 * Why a media request failed. "not-in-room": join first. "unknown-transport" / "unknown-producer" /
 * "unknown-consumer": it does not exist (any more), e.g. its owner just left. "invalid": the request
 * was malformed. "failed": the media server refused it. "too-fast": too many requests in a short while.
 */
export type MediaError =
  "not-in-room" | "unknown-transport" | "unknown-producer" | "unknown-consumer" | "invalid" | "failed" | "too-fast";

/** The reply to a media request: its result, or why it failed. */
export type MediaReply<T extends object = object> = ({ ok: true } & T) | { ok: false; error: MediaError };

// --- Chat -------------------------------------------------------------------------------------------

/**
 * A chat message, as the server made it: the server picks the ID and time, and takes the sender and
 * name from who sent it, so a browser can only choose the text. `name` is the sender's name when they
 * sent it, so it stays readable after they leave. Messages go to everyone in the room.
 */
export type ChatMessage = {
  id: string;
  from: ParticipantId;
  name: string;
  /** May be empty when the message carries a file. */
  text: string;
  /** When the server received it, in milliseconds since 1970 (the server's clock). */
  sentAt: number;
  /** A file shared with the message (roadmap 3.7); download it with fileLink. */
  file: SharedFile | null;
};

// --- Files and notes (roadmap 3.7) -------------------------------------------------------------------

/** A file shared in a meeting's chat. It is kept in S3-compatible storage, never on the server. */
export type SharedFile = {
  id: string;
  /** As uploaded, cleaned by cleanFileName. */
  name: string;
  /** Bytes. */
  size: number;
};

/**
 * Why a file could not be shared or fetched. "unavailable": file sharing is off on this server, or the
 * storage or database could not be reached. "too-large": over JoinSuccess.files.maxBytes. "too-many":
 * the meeting holds as many files as it may. "not-uploaded": shareFile came before the upload finished,
 * or the upload failed. "not-found": no such file in your meeting.
 */
export type FileError =
  "not-in-room" | "invalid" | "too-large" | "too-many" | "too-fast" | "unavailable" | "not-uploaded" | "not-found";

/**
 * Post the file to `url` as multipart/form-data: every one of `fields`, then the file as `file` (last).
 * The storage only accepts this file name, its content type and at most the size asked for.
 */
export type UploadForm = { url: string; fields: Record<string, string> };

export type UploadReply = { ok: true; fileId: string; form: UploadForm } | { ok: false; error: FileError };
export type FileLinkReply = { ok: true; url: string } | { ok: false; error: FileError };
export type ShareFileReply = { ok: true; message: ChatMessage } | { ok: false; error: FileError | ChatError };

/** The meeting's shared notes: plain text, and a version that goes up with every change. */
export type Notes = { text: string; version: number };

/**
 * editNotes' answer. "conflict": someone changed the notes since `base`; `notes` is the latest, to
 * rebase your edit on (rebaseEdit) and send again. "too-long": over NOTES_MAX_LENGTH.
 */
export type NotesReply =
  | { ok: true; version: number }
  | { ok: false; error: "conflict"; notes: Notes }
  | { ok: false; error: "not-in-room" | "too-long" | "too-fast" | "invalid" };

/**
 * Why a message was not sent. "not-in-room": join first. "invalid": empty or too long once cleaned
 * (see cleanChatText). "too-fast": too many messages in a short time; wait a moment.
 */
export type ChatError = "not-in-room" | "invalid" | "too-fast";

export type ChatReply = { ok: true; message: ChatMessage } | { ok: false; error: ChatError };

// --- Recording (roadmap 3.8) ------------------------------------------------------------------------

/**
 * A recording in progress: everyone in the room is shown it, newcomers included. `since` is when it
 * started (milliseconds since 1970, the server's clock); `by` is the host who started it.
 */
export type RecordingState = { since: number; by: string };

/**
 * Why a recording could not be started or stopped. "not-allowed": only the host records.
 * "unavailable": recording is off on this server (no storage or no FFmpeg), or the meeting's history
 * could not be saved. "already": it is already recording (start) or not recording (stop).
 */
export type RecordingError = "not-in-room" | "not-allowed" | "unavailable" | "already" | "too-fast";

export type RecordingReply = { ok: true } | { ok: false; error: RecordingError };

// --- Reactions and raised hands ---------------------------------------------------------------------

/** Someone's reaction (one of REACTIONS), shown for a moment on their tile. Not kept by the server. */
export type ReactionEvent = { id: string; from: ParticipantId; emoji: Reaction };

/** "not-in-room": join first. "invalid": not one of REACTIONS. "too-fast": too many in a short time. */
export type ReactionError = "not-in-room" | "invalid" | "too-fast";

export type ReactionReply = { ok: true } | { ok: false; error: ReactionError };

/** The reply to raiseHand: you as the room now sees you (with `hand` set by the server), or why not. */
export type RaiseHandReply =
  { ok: true; self: Participant } | { ok: false; error: "not-in-room" | "invalid" | "too-fast" };

// --- Roles and moderation ---------------------------------------------------------------------------

/**
 * Why a moderation request was refused. "not-in-room": join first. "invalid": malformed. "not-found":
 * nobody with that ID is in your room (or, for admitting and denying, waiting to join it). "not-allowed":
 * your role does not allow it on them (moderators act only on participants; only the host changes roles,
 * locks or sets the waiting room; nobody does these to themselves). "room-full": admitting someone would
 * take the meeting past its size limit. "server-full": admitting them would take the server past its
 * limit on people in meetings at once. "too-fast": too many such requests in a short while.
 */
export type ModerationError =
  "not-in-room" | "invalid" | "not-found" | "not-allowed" | "room-full" | "server-full" | "too-fast";

/** `self` is you after the request: handing over the host role makes you a moderator. */
export type ModerationReply = { ok: true; self: Participant } | { ok: false; error: ModerationError };

/**
 * Why you changed without asking to: "muted" (someone muted your microphone; only you can turn it back
 * on), "hand-lowered", "role", "share-stopped" (a host or moderator stopped your screen share) or
 * "share-taken" (`by` started sharing, which ended yours). `by` is who did it, or null when the server
 * did (the host left and the role passed on, or the meeting's creator came back and took it).
 * After "share-stopped" or "share-taken", stop capturing the screen: the server has closed it.
 */
export type SelfChange = {
  kind: "muted" | "hand-lowered" | "role" | "share-stopped" | "share-taken";
  by: string | null;
};

// --- Waiting room -----------------------------------------------------------------------------------
//
// Some people ask to join instead of walking in, and wait until a host or moderator admits or denies
// them: guests always, and everyone else too while the host has the waiting room on. The meeting's
// creator never waits, nor does someone reconnecting to a place they hold, nor the first person into an
// empty meeting (there is nobody to ask). Waiting is not being in the room: someone waiting sees and
// hears nothing, and the room does not see them, apart from its host and moderators.

/** Someone asking to join, as the host and moderators see them. The name comes from their join token. */
export type WaitingPerson = {
  /** Made by the server for this request; not a participant ID (they become a participant when admitted). */
  id: string;
  name: string;
  guest: boolean;
  /** When they started waiting (milliseconds since 1970, the server's clock); the list is in this order. */
  since: number;
};

/** A successful join: everything the page needs to be in the meeting. See JoinResult. */
export type JoinSuccess = {
  ok: true;
  self: Participant;
  peers: Participant[];
  rtc: RtcConfig;
  router: MediasoupObject;
  producers: ProducerInfo[];
  activeSpeaker: ParticipantId | null;
  chat: ChatMessage[];
  locked: boolean;
  /** Whether everyone (not only guests) asks to join. */
  waitingRoom: boolean;
  /** Who is waiting to join, for the host and moderators; empty for everyone else. */
  waiting: WaitingPerson[];
  resume: string;
  /** The meeting's shared notes so far. */
  notes: Notes;
  /** Whether files can be shared here, and how large (null: file sharing is off). */
  files: { maxBytes: number } | null;
  /** The recording going on now, if any. */
  recording: RecordingState | null;
  /** Whether this server can record meetings (the host's Record button). */
  canRecord: boolean;
};

/**
 * The server's reply to joinRoom. On success, `self` is you as the others see you, `peers` lists
 * everyone else in the room (including anyone whose place is kept while they reconnect), `rtc` says
 * how to reach the media server, `router` is the room's media capabilities (load them into the
 * browser's mediasoup Device), `producers` is what the others are already sending, `activeSpeaker` is
 * who spoke last (null before anyone has), `chat` is the room's recent messages, oldest first, `locked` says
 * whether the host locked the meeting to newcomers, `waitingRoom` and `waiting` describe the waiting room,
 * and `resume` is a private token: sending it with the next joinRoom after a lost connection keeps your
 * place, your identity and your media in the room.
 * `ok: "waiting"`: you are in the waiting room. The answer comes later, as `admitted` (with this same
 * success shape), `denied`, or `waitingReset`.
 * A full room's error says how many people it holds (`limit`).
 */
export type JoinResult = JoinSuccess | { ok: "waiting" } | { ok: false; error: JoinError; limit?: number };

export interface ServerToClientEvents {
  /** Someone joined your room. Their media follows as producerAdded. */
  peerJoined: (participant: Participant) => void;
  /** Someone left your room, or lost their connection for longer than the grace period. */
  peerLeft: (payload: { id: ParticipantId; reason: LeaveReason }) => void;
  /** Someone in your room changed: they muted, turned their camera off, or started or stopped reconnecting. */
  participantUpdated: (participant: Participant) => void;
  /** Someone in your room started sending their microphone or camera: consume it to receive it. */
  producerAdded: (producer: ProducerInfo) => void;
  /** Something you were receiving stopped (its sender left or replaced it): remove its track. */
  consumerClosed: (payload: { consumerId: string }) => void;
  /**
   * The size of a camera you are receiving changed: `layer` is the one arriving now (0 smallest, up to
   * SIMULCAST_LAYERS − 1), or null when none is (your connection can't carry even the smallest, or you
   * turned it off): show that video as paused.
   */
  consumerLayers: (payload: { consumerId: string; layer: number | null }) => void;
  /**
   * Someone else became the loudest voice in the room (you included). Sent only when it changes, so
   * whoever it names stays the active speaker through silence until someone else talks.
   */
  activeSpeaker: (payload: { id: ParticipantId }) => void;
  /** A chat message in your room, yours included (the same message your sendChat reply carries). */
  chatMessage: (message: ChatMessage) => void;
  /** Someone changed the meeting's notes (never sent for your own change: the editNotes reply covers it). */
  notesUpdated: (payload: Notes & { by: string }) => void;
  /**
   * The meeting started or stopped being recorded (null: stopped). `by` is who did it, or null when
   * the server stopped it (it reached its longest length, or it failed).
   */
  recordingChanged: (payload: { recording: RecordingState | null; by: string | null }) => void;
  /** Someone in your room reacted, you included. Raised hands come as participantUpdated instead. */
  reaction: (reaction: ReactionEvent) => void;
  /**
   * Someone else changed you: muted you, lowered your hand, or changed your role. The others get
   * participantUpdated as usual (you never get your own).
   */
  selfUpdated: (payload: { self: Participant; change: SelfChange }) => void;
  /** A host or moderator removed you: you are out of the room already. The others get peerLeft ("removed"). */
  removed: (payload: { by: string }) => void;
  /** The host locked or unlocked the meeting. */
  roomLocked: (payload: { locked: boolean; by: string }) => void;

  // Waiting room.

  /** The host turned the waiting room on (everyone asks to join) or off (only guests do). */
  waitingRoomChanged: (payload: { on: boolean; by: string }) => void;
  /**
   * Who is waiting to join now, oldest first. Sent to the host and moderators whenever it changes, and
   * (empty) to someone who stops being host or moderator.
   */
  waitingList: (payload: { waiting: WaitingPerson[] }) => void;
  /** You were waiting, and a host or moderator let you in: you are in the meeting now, as after a join. */
  admitted: (result: JoinSuccess) => void;
  /** You were waiting, and a host or moderator turned you away. You are no longer waiting. */
  denied: (payload: { by: string }) => void;
  /**
   * You were waiting, and everyone in the meeting left, so nobody can let you in. Ask again: the first
   * one back in starts the meeting afresh.
   */
  waitingReset: () => void;
}

export interface ClientToServerEvents {
  /**
   * Join a room, leaving any other room first. `token` is a join token for this room, from
   * POST /meetings/:code/join; it also sets the name the others see. `media` is your microphone and
   * camera state. Repeating it for the room you are already in is harmless: you get the same peers
   * back and nobody is told twice.
   */
  joinRoom: (
    payload: { roomId: RoomId; token: string; resume?: string; media?: MediaState },
    ack: (result: JoinResult) => void,
  ) => void;
  /** Leave your room. Harmless if you are not in one. */
  leaveRoom: () => void;
  /** Your microphone or camera was turned on or off; the rest of the room is told. */
  updateMedia: (media: MediaState) => void;
  /** Send a chat message to everyone in your room. The reply carries the message as the others get it. */
  sendChat: (payload: { text: string }, ack: (reply: ChatReply) => void) => void;
  /**
   * Ask to share a file: the reply is a form to upload it with (see UploadForm). Then send shareFile.
   * `type` is the browser's MIME type for it (File.type; may be empty).
   */
  requestUpload: (payload: { name: string; size: number; type: string }, ack: (reply: UploadReply) => void) => void;
  /** The upload is done: the file goes to the room as a chat message, with `text` if any. */
  shareFile: (payload: { fileId: string; text?: string }, ack: (reply: ShareFileReply) => void) => void;
  /** A link that downloads a file shared in your meeting, working for a few minutes. */
  fileLink: (payload: { fileId: string }, ack: (reply: FileLinkReply) => void) => void;
  /** Replace the meeting's notes with `text`, if they are still at version `base`. */
  editNotes: (payload: { text: string; base: number }, ack: (reply: NotesReply) => void) => void;
  /** Host only: start recording the meeting; everyone is told with recordingChanged. */
  startRecording: (payload: Record<string, never>, ack: (reply: RecordingReply) => void) => void;
  /** Host only: stop the recording. It is made into one video and appears in the meeting's history. */
  stopRecording: (payload: Record<string, never>, ack: (reply: RecordingReply) => void) => void;
  /** React with one of REACTIONS; everyone in the room, you included, gets it as `reaction`. */
  react: (payload: { emoji: Reaction }, ack: (reply: ReactionReply) => void) => void;
  /**
   * Raise or lower your hand. The others get participantUpdated; raising it again while it is up keeps
   * your place in the order. Hosts and moderators can also lower it (lowerHand).
   */
  raiseHand: (payload: { raised: boolean }, ack: (reply: RaiseHandReply) => void) => void;

  // Moderation. The server checks each request against the sender's role (see Role, ModerationError).

  /**
   * Mute someone: the server stops passing on their microphone, and their page shows them muted. Only
   * they can turn it back on. Host and moderators.
   */
  muteParticipant: (payload: { id: ParticipantId }, ack: (reply: ModerationReply) => void) => void;
  /** Lower someone's raised hand. Host and moderators. */
  lowerHand: (payload: { id: ParticipantId }, ack: (reply: ModerationReply) => void) => void;
  /**
   * Remove someone from the meeting. A signed-in account cannot come back while the meeting lasts; a
   * guest can, unless the meeting is locked. Host and moderators.
   */
  removeParticipant: (payload: { id: ParticipantId }, ack: (reply: ModerationReply) => void) => void;
  /** Make someone moderator or participant, or hand them the host role (you become moderator). Host only. */
  setRole: (payload: { id: ParticipantId; role: Role }, ack: (reply: ModerationReply) => void) => void;
  /** Lock the meeting to newcomers, or unlock it. Host only. */
  /** Stop someone's screen share. Host and moderators (moderators: participants only, as with mute). */
  stopShare: (payload: { id: ParticipantId }, ack: (reply: ModerationReply) => void) => void;
  lockRoom: (payload: { locked: boolean }, ack: (reply: ModerationReply) => void) => void;
  /** Make everyone ask to join (on), or only guests (off). Host only. */
  setWaitingRoom: (payload: { on: boolean }, ack: (reply: ModerationReply) => void) => void;
  /** Let someone in from the waiting room (WaitingPerson.id). Host and moderators. */
  admitParticipant: (payload: { id: string }, ack: (reply: ModerationReply) => void) => void;
  /** Turn someone in the waiting room away. Host and moderators. */
  denyParticipant: (payload: { id: string }, ack: (reply: ModerationReply) => void) => void;

  // Media requests. Each acts only inside your room, on your own transports, producers and consumers.

  /**
   * Make a transport to the media server, replacing (and closing) any you had in that direction.
   * For "recv", `rtpCapabilities` says what your browser can play (the Device's rtpCapabilities).
   */
  createTransport: (
    payload: { direction: TransportDirection; rtpCapabilities?: MediasoupObject },
    ack: (reply: MediaReply<{ transport: TransportInfo }>) => void,
  ) => void;
  /** Finish connecting a transport: your side's DTLS (encryption) parameters. */
  connectTransport: (
    payload: { transportId: string; dtlsParameters: MediasoupObject },
    ack: (reply: MediaReply) => void,
  ) => void;
  /** Start sending your microphone or camera, replacing what you sent of that kind before. */
  produce: (
    payload: { transportId: string; kind: MediaKind; source: MediaSource; rtpParameters: MediasoupObject },
    ack: (reply: MediaReply<{ id: string }>) => void,
  ) => void;
  /** Receive someone's microphone or camera. The consumer starts paused: resume it once it is set up. */
  consume: (payload: { producerId: string }, ack: (reply: MediaReply<{ consumer: ConsumerInfo }>) => void) => void;
  resumeConsumer: (payload: { consumerId: string }, ack: (reply: MediaReply) => void) => void;
  /** Stop sending one of your producers (ending a screen share closes "screen" and "screen-audio"). */
  closeProducer: (payload: { source: MediaSource }, ack: (reply: MediaReply) => void) => void;
  /**
   * Choose the size of a camera you receive: `layer` 0 (smallest) up to SIMULCAST_LAYERS − 1, the most
   * you want (the server sends less when your connection can't carry it); null to stop receiving its
   * video (audio only). Other media ignore the size.
   */
  setConsumerLayer: (payload: { consumerId: string; layer: number | null }, ack: (reply: MediaReply) => void) => void;
  /** The transport's network path broke: new ICE parameters to look for a new one with. */
  restartIce: (
    payload: { transportId: string },
    ack: (reply: MediaReply<{ iceParameters: MediasoupObject }>) => void,
  ) => void;
}
