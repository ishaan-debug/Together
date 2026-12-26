// The media server (SFU): mediasoup worker processes, and one router per room.
//
// A worker is a separate C++ process that moves the media; each uses at most one CPU core. Every
// worker listens on one port (UDP and TCP) through a WebRtcServer, so the firewall only needs one
// port per worker rather than a port per person. A router is one room's switchboard: it takes each
// person's microphone and camera and forwards them to everyone else in that room. Rooms are spread
// across the workers in turn.

import * as mediasoup from "mediasoup";
import type { types } from "mediasoup";
import type { MediaSource, RoomId } from "@together/shared";

import { config } from "../config.js";

/**
 * What browsers may send: Opus for audio, VP8 and H.264 for video. Every current browser supports
 * VP8; H.264 (the "baseline" profile every hardware encoder has) helps older Safari and phones.
 */
const MEDIA_CODECS: types.RouterRtpCodecCapability[] = [
  { kind: "audio", mimeType: "audio/opus", clockRate: 48000, channels: 2 },
  { kind: "video", mimeType: "video/VP8", clockRate: 90000 },
  {
    kind: "video",
    mimeType: "video/H264",
    clockRate: 90000,
    parameters: { "packetization-mode": 1, "profile-level-id": "42e01f", "level-asymmetry-allowed": 1 },
  },
];

type MediaWorker = { worker: types.Worker; webRtcServer: types.WebRtcServer };
type RouterData = {
  /** Which worker it runs on (mediasoup has no link from a router back to its worker). */
  worker: number;
  /** Listens to everyone's microphone and says who is speaking. */
  speakers?: types.ActiveSpeakerObserver;
  /** The participant who spoke last, once anyone has. */
  activeSpeaker?: string;
  /** Says whose microphones carry speech, for talk time in the meeting's analytics (roadmap 3.10). */
  levels?: types.AudioLevelObserver;
};
export type Router = types.Router<RouterData>;

/** Producers carry who sent them (so the speaker observer can say who is speaking) and what they carry. */
export type ProducerData = { participantId: string; source: MediaSource };

// How often the speaker observer re-decides, in milliseconds. Short enough to follow a conversation,
// long enough that a cough does not move the highlight.
const SPEAKER_INTERVAL_MS = 300;

let speakerListener: ((roomId: RoomId, participantId: string) => void) | undefined;

/**
 * How often, in milliseconds, the level observer says who is talking: each microphone above
 * TALK_THRESHOLD_DB in a period counts as TALK_INTERVAL_MS of talk time. -50 dBov is quiet speech;
 * a silent room's background noise is below it.
 */
export const TALK_INTERVAL_MS = 500;
const TALK_THRESHOLD_DB = -50;

let talkListener: ((roomId: RoomId, participantIds: string[]) => void) | undefined;

/** Called every TALK_INTERVAL_MS with whose microphones carried speech in a room in that period. */
export function onTalking(listener: (roomId: RoomId, participantIds: string[]) => void) {
  talkListener = listener;
}

/** Called whenever a room's active speaker changes. */
export function onActiveSpeaker(listener: (roomId: RoomId, participantId: string) => void) {
  speakerListener = listener;
}

const workers: MediaWorker[] = [];
let nextWorker = 0;

/**
 * Each room's router, created on first use. The promise lets two people joining at once share one;
 * `router` is set as soon as it exists, so closing it never waits.
 */
type RouterEntry = { promise: Promise<Router>; router?: Router };
const routers = new Map<RoomId, RouterEntry>();

/** Starts the workers. The server calls this once, before accepting connections. */
export async function startMediaServer() {
  const { workers: count, listenIp, announcedAddress, port } = config.media;
  for (let i = 0; i < count; i++) {
    const worker = await mediasoup.createWorker({ logLevel: "warn" });
    // The worker crashed. Its rooms' media is gone and cannot be moved, so stop the whole server
    // and let the process manager start it again; browsers rejoin by themselves.
    worker.on("died", (error) => {
      console.error(`mediasoup worker ${worker.pid} died; exiting so the server restarts:`, error);
      process.exit(1);
    });
    const listen = { ip: listenIp, announcedAddress, port: port + i };
    const webRtcServer = await worker.createWebRtcServer({
      listenInfos: [
        { protocol: "udp", ...listen },
        // For networks that block UDP. TURN over TCP is the other way round such networks.
        { protocol: "tcp", ...listen },
      ],
    });
    workers.push({ worker, webRtcServer });
  }
}

export function describeMediaServer() {
  const { workers: count, listenIp, announcedAddress, port } = config.media;
  const ports = count === 1 ? `port ${port}` : `ports ${port}-${port + count - 1}`;
  return `${count} worker(s) on ${listenIp}, ${ports} (UDP and TCP), announced as ${announcedAddress ?? listenIp}`;
}

/**
 * The room's router, made on the next worker in turn if the room has none yet. It may have been
 * closed by the time the caller gets it (the room emptied meanwhile): then ask again for a new one.
 */
export function routerFor(roomId: RoomId): Promise<Router> {
  const existing = routers.get(roomId);
  if (existing && !existing.router?.closed) return existing.promise;
  const index = nextWorker++ % workers.length;
  const entry: RouterEntry = { promise: createRoomRouter(roomId, index) };
  routers.set(roomId, entry);
  // Registered before any caller awaits the promise, so `router` is set before they continue.
  entry.promise.then(
    (router) => {
      entry.router = router;
    },
    // Creating it failed: forget it, so the next join tries again.
    () => {
      if (routers.get(roomId) === entry) routers.delete(roomId);
    },
  );
  return entry.promise;
}

/** A router with its speaker and level observers, which close with it. */
async function createRoomRouter(roomId: RoomId, index: number): Promise<Router> {
  const router = await workers[index].worker.createRouter<RouterData>({
    mediaCodecs: MEDIA_CODECS,
    appData: { worker: index },
  });
  try {
    const speakers = await router.createActiveSpeakerObserver({ interval: SPEAKER_INTERVAL_MS });
    speakers.on("dominantspeaker", ({ producer }) => {
      const { participantId } = producer.appData as ProducerData;
      router.appData.activeSpeaker = participantId;
      speakerListener?.(roomId, participantId);
    });
    router.appData.speakers = speakers;
    const levels = await router.createAudioLevelObserver({
      maxEntries: 100,
      threshold: TALK_THRESHOLD_DB,
      interval: TALK_INTERVAL_MS,
    });
    levels.on("volumes", (volumes) =>
      talkListener?.(
        roomId,
        volumes.map((v) => (v.producer.appData as ProducerData).participantId),
      ),
    );
    router.appData.levels = levels;
  } catch (error) {
    router.close();
    throw error;
  }
  return router;
}

/** Closes the room's router, and with it every transport, producer and consumer in the room. */
export function closeRouter(roomId: RoomId) {
  const entry = routers.get(roomId);
  if (!entry) return;
  routers.delete(roomId);
  if (entry.router) entry.router.close();
  else entry.promise.then((router) => router.close()).catch(() => {});
}

/** A transport to one browser, through the shared port of the worker the room's router runs on. */
export async function createWebRtcTransport(router: Router) {
  const transport = await router.createWebRtcTransport({
    webRtcServer: workers[router.appData.worker].webRtcServer,
    enableUdp: true,
    enableTcp: true,
    preferUdp: true,
  });
  return transport;
}
