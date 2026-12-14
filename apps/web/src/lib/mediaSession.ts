// The browser's side of the media server (SFU), with mediasoup-client. Replaces the one-to-one
// RTCPeerConnection of 1.2.
//
// The browser keeps two connections ("transports") to the server: one sends its microphone and camera
// (a "producer" each), the other receives everyone else's (a "consumer" for each of their producers).
// Every step is a request over the signaling socket; the media itself goes straight to the server.
//
// When a transport's network path breaks (Wi-Fi to mobile data, a relay restarting), it is repaired
// in place with an ICE restart, asked for from the server. Only if nothing works for a while does the
// call end. A dropped signaling connection does not stop the media: transports keep running, and
// after rejoining the page calls sync() to catch up with what changed meanwhile.
//
// The camera is sent in SIMULCAST_LAYERS sizes at once (simulcast). For each camera received, the page
// says which size it needs (setVideoQuality, from how big the tiles are) or none (audio only); the
// server sends that or, when the connection can't carry it, a smaller one or none, and says so
// (layersChanged), so a tile can show its video as paused.
//
// A shared screen is sent on the same transport as more producers ("screen", and "screen-audio" for a
// shared tab's sound), and received apart from people's cameras, one stream per presenter.

import { Device } from "mediasoup-client";
import type { types } from "mediasoup-client";
import type { Socket } from "socket.io-client";
import { SIMULCAST_LAYERS } from "@together/shared";
import type {
  ClientToServerEvents,
  MediaSource,
  MediasoupObject,
  ParticipantId,
  ProducerInfo,
  RtcConfig,
  ServerToClientEvents,
} from "@together/shared";

type SignalingSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

// How long the server has to answer a media request.
const REQUEST_TIMEOUT_MS = 10000;
// A transport normally connects within a second or two. Without any working route (UDP and TCP to
// the server blocked, and no TURN) the browser would wait forever, so give up after this long.
const CONNECT_TIMEOUT_MS = 20000;
// "disconnected" often clears up by itself within a second or two; only then start repairing.
const DISCONNECT_GRACE_MS = 3000;
// While repairing, ask the server for a fresh ICE restart this often…
const RESTART_INTERVAL_MS = 5000;
// …and end the call if it is not back within this long.
const RECOVERY_TIMEOUT_MS = 30000;

const NO_ROUTE = "Couldn't connect to the meeting's media server. A firewall or network may be blocking the call.";
const CONNECTION_LOST = "The connection to the meeting was lost and could not be restored.";
const UNSUPPORTED = "This browser can't take part in calls. Try a recent Chrome, Edge, Firefox or Safari.";
const SETUP_FAILED = "Your browser could not set up the call.";

/** "reconnecting": the media connection was up, its network path broke, and it is being repaired. */
export type CallState = "connecting" | "connected" | "reconnecting";

export type MediaSessionOptions = {
  socket: SignalingSocket;
  /** The room's media capabilities, from the join reply. */
  router: MediasoupObject;
  /** STUN/TURN servers and policy, from the join reply. */
  rtc: RtcConfig;
  /** Local camera and microphone to send. */
  stream: MediaStream;
  /**
   * Everyone's media as it now stands: microphone and camera, one stream per person, and shared screens
   * (picture and sound), one stream per presenter. Called on every change.
   */
  onStreams: (people: Map<ParticipantId, MediaStream>, screens: Map<ParticipantId, MediaStream>) => void;
  onStateChange: (state: CallState) => void;
  /**
   * The people whose camera we should be receiving but whose video isn't arriving, because our
   * connection can't carry even its smallest size. Not those switched off by audio only.
   */
  onVideoPaused: (people: Set<ParticipantId>) => void;
  /** The camera size to ask for, and audio only, until setVideoQuality changes them. */
  quality: VideoQuality;
  /** Called at most once: the call cannot go on. The session is closed by then. */
  onError: (error: Error) => void;
};

/** What the page wants of the cameras it receives: a size (simulcast layer), or none at all. */
export type VideoQuality = { layer: number; audioOnly: boolean };

/**
 * The camera sizes sent at once, smallest first: a quarter, half and full size of what the camera gives
 * (720p asked for: 180p, 360p, 720p). Together they stay under the server's sending limit (1.5 Mbit/s).
 */
const SIMULCAST_ENCODINGS: RTCRtpEncodingParameters[] = [
  { scaleResolutionDownBy: 4, maxBitrate: 100_000 },
  { scaleResolutionDownBy: 2, maxBitrate: 300_000 },
  { scaleResolutionDownBy: 1, maxBitrate: 900_000 },
];
if (SIMULCAST_ENCODINGS.length !== SIMULCAST_LAYERS) throw new Error("SIMULCAST_ENCODINGS must match SIMULCAST_LAYERS");

/** The camera size that suits a tile this many CSS pixels high on this screen. */
export function layerForHeight(cssHeight: number): number {
  const pixels = cssHeight * (typeof window === "undefined" ? 1 : window.devicePixelRatio || 1);
  return pixels <= 200 ? 0 : pixels <= 400 ? 1 : SIMULCAST_LAYERS - 1;
}

export type MediaSession = {
  /** Connects to the server, sends the local media and receives `producers`. */
  start: (producers: ProducerInfo[]) => Promise<void>;
  /**
   * True if setting up stopped part-way (the signaling connection dropped): make a new session
   * after rejoining. The server replaces whatever this one had left there.
   */
  readonly incomplete: boolean;
  /** Someone started sending: receive it. Repeats are ignored. */
  addProducer: (producer: ProducerInfo) => void;
  /** Something being received stopped (its sender left or replaced it). */
  removeConsumer: (consumerId: string) => void;
  /** Someone left: stop receiving them. */
  removeParticipant: (id: ParticipantId) => void;
  /**
   * After rejoining: `producers` is everything there is now. Receive what was added meanwhile, drop
   * what stopped, use the fresh STUN/TURN settings, and repair a broken connection now.
   */
  sync: (producers: ProducerInfo[], rtc: RtcConfig) => void;
  /** Send a different camera or microphone (after a device switch) without reconnecting. */
  replaceTracks: (stream: MediaStream) => void;
  /**
   * Start sending a captured screen (its video, and its audio track if it has one), replacing any
   * share of ours. Throws if the call is not set up yet or the server refused it.
   */
  shareScreen: (screen: MediaStream) => Promise<void>;
  /**
   * Stop sending our screen. `tellServer`: false when the server already closed it (someone took over,
   * or a host stopped it).
   */
  stopShare: (tellServer: boolean) => void;
  /** Change the camera size asked for, or switch audio only on or off, for every camera received. */
  setVideoQuality: (quality: VideoQuality) => void;
  /** The server says which size of a camera is arriving (null: none). */
  layersChanged: (consumerId: string, layer: number | null) => void;
  /** Close everything. Safe to call more than once; no callbacks run afterwards. */
  destroy: () => void;
};

/** A media request the server answered with an error, or did not answer. */
class RequestError extends Error {}

type MediaRequest =
  | "createTransport"
  | "connectTransport"
  | "produce"
  | "consume"
  | "resumeConsumer"
  | "restartIce"
  | "closeProducer"
  | "setConsumerLayer";
/** What the server answers a media request with. */
type ReplyTo<E extends MediaRequest> = Parameters<Parameters<ClientToServerEvents[E]>[1]>[0];

type Direction = "send" | "recv";
type TransportWatch = {
  everConnected: boolean;
  state: types.ConnectionState;
  connect?: ReturnType<typeof setTimeout>;
  disconnect?: ReturnType<typeof setTimeout>;
  recovery?: ReturnType<typeof setTimeout>;
  restart?: ReturnType<typeof setInterval>;
};

export function createMediaSession({
  socket,
  router,
  rtc: initialRtc,
  stream,
  onStreams,
  onStateChange,
  onVideoPaused,
  quality: initialQuality,
  onError,
}: MediaSessionOptions): MediaSession {
  let quality = initialQuality;
  /** For each camera received: the size last asked for (null: off), and the size arriving (null: none). */
  const asked = new Map<string, number | null>();
  const arriving = new Map<string, number | null>();
  let closed = false;
  let rtc = initialRtc;
  let started = false;
  let incomplete = false;
  let state: CallState = "connecting";
  let device: Device | null = null;
  const transports: Partial<Record<Direction, types.Transport>> = {};
  const watches: Record<Direction, TransportWatch> = {
    send: { everConnected: false, state: "new" },
    recv: { everConnected: false, state: "new" },
  };
  const producers = new Map<MediaSource, types.Producer>();
  /** By consumer ID. */
  const consumers = new Map<string, { consumer: types.Consumer; participantId: ParticipantId; source: MediaSource }>();
  /** Producers being received or about to be, so each is consumed once. */
  const wanted = new Set<string>();
  /** Producers announced while still setting up, to receive once the receive transport exists. */
  const early: ProducerInfo[] = [];

  /** Sends a media request and waits for its answer; throws if it failed or got none. */
  const request = async <E extends MediaRequest>(
    event: E,
    payload: Parameters<ClientToServerEvents[E]>[0],
  ): Promise<Extract<ReplyTo<E>, { ok: true }>> => {
    // Socket.IO's typings cannot follow a generic event name; the contract types the reply.
    const emit = socket.timeout(REQUEST_TIMEOUT_MS) as unknown as {
      emitWithAck: (event: string, payload: unknown) => Promise<{ ok: boolean; error?: string }>;
    };
    let reply;
    try {
      reply = await emit.emitWithAck(event, payload);
    } catch {
      throw new RequestError(`${event}: no answer`);
    }
    if (!reply.ok) throw new RequestError(`${event}: ${reply.error}`);
    return reply as never;
  };

  const destroy = () => {
    if (closed) return;
    closed = true;
    for (const watch of Object.values(watches)) clearWatch(watch);
    // With stopTracks off, closing leaves the camera and microphone running for the page.
    transports.send?.close();
    transports.recv?.close();
    producers.clear();
    consumers.clear();
    wanted.clear();
  };

  const fail = (error: Error) => {
    if (closed) return;
    destroy();
    onError(error);
  };

  /** Everyone's tracks, one stream per person and one per shared screen, once receiving is up. */
  const publishStreams = () => {
    if (closed || !watches.recv.everConnected) return;
    const people = new Map<ParticipantId, MediaStreamTrack[]>();
    const screens = new Map<ParticipantId, MediaStreamTrack[]>();
    for (const { consumer, participantId, source } of consumers.values()) {
      const into = source === "screen" || source === "screen-audio" ? screens : people;
      into.set(participantId, [...(into.get(participantId) ?? []), consumer.track]);
    }
    const asStreams = (tracks: Map<ParticipantId, MediaStreamTrack[]>) =>
      new Map([...tracks].map(([id, list]) => [id, new MediaStream(list)]));
    onStreams(asStreams(people), asStreams(screens));
  };

  // --- Connection state and repair ---------------------------------------------------------------

  function clearWatch(watch: TransportWatch) {
    clearTimeout(watch.connect);
    clearTimeout(watch.disconnect);
    clearTimeout(watch.recovery);
    clearInterval(watch.restart);
    watch.connect = watch.disconnect = watch.recovery = watch.restart = undefined;
  }

  const updateState = () => {
    const active = Object.values(watches).filter((w) => w.state !== "new");
    const next: CallState = active.some((w) => w.everConnected && w.state !== "connected")
      ? "reconnecting"
      : active.length > 0 && active.every((w) => w.state === "connected")
        ? "connected"
        : "connecting";
    if (next === state || closed) return;
    state = next;
    onStateChange(next);
  };

  const restartIce = (direction: Direction) => {
    const transport = transports[direction];
    if (!transport || closed || watches[direction].state === "connected") return;
    // The server makes new ICE credentials; the transport then looks for a new path with them.
    request("restartIce", { transportId: transport.id })
      .then(({ iceParameters }) => transport.restartIce({ iceParameters: iceParameters as types.IceParameters }))
      .catch((error: unknown) => console.warn(`Restarting the ${direction} connection failed; will retry`, error));
  };

  const startRecovery = (direction: Direction) => {
    const watch = watches[direction];
    if (closed || watch.recovery) return;
    watch.recovery = setTimeout(() => fail(new Error(CONNECTION_LOST)), RECOVERY_TIMEOUT_MS);
    restartIce(direction);
    watch.restart = setInterval(() => restartIce(direction), RESTART_INTERVAL_MS);
  };

  const watchTransport = (direction: Direction, transport: types.Transport) => {
    const watch = watches[direction];
    transport.on("connectionstatechange", (next) => {
      if (closed || transports[direction] !== transport) return;
      watch.state = next;
      switch (next) {
        case "connecting":
          watch.connect ??= setTimeout(() => {
            if (!watch.everConnected) fail(new Error(NO_ROUTE));
          }, CONNECT_TIMEOUT_MS);
          break;
        case "connected":
          clearWatch(watch);
          if (!watch.everConnected) {
            watch.everConnected = true;
            if (direction === "recv") publishStreams();
          }
          break;
        case "disconnected":
          if (!watch.everConnected) break;
          clearTimeout(watch.disconnect);
          watch.disconnect = setTimeout(() => startRecovery(direction), DISCONNECT_GRACE_MS);
          break;
        case "failed":
          // Before the first connection the connect timeout decides; afterwards, try to repair.
          if (watch.everConnected) startRecovery(direction);
          else fail(new Error(NO_ROUTE));
          break;
      }
      updateState();
    });
    // Our side's encryption keys, which the server needs before media can flow.
    transport.on("connect", ({ dtlsParameters }, callback, errback) => {
      request("connectTransport", { transportId: transport.id, dtlsParameters: dtlsParameters as MediasoupObject })
        .then(() => callback())
        .catch(errback);
    });
  };

  const createTransport = async (direction: Direction) => {
    const { transport: info } = await request("createTransport", {
      direction,
      rtpCapabilities: direction === "recv" ? (device!.rtpCapabilities as unknown as MediasoupObject) : undefined,
    });
    if (closed) return null;
    const options: types.TransportOptions = {
      id: info.id,
      iceParameters: info.iceParameters as types.IceParameters,
      iceCandidates: info.iceCandidates as unknown as types.IceCandidate[],
      dtlsParameters: info.dtlsParameters as types.DtlsParameters,
      iceServers: rtc.iceServers,
      iceTransportPolicy: rtc.iceTransportPolicy,
    };
    const transport =
      direction === "send" ? device!.createSendTransport(options) : device!.createRecvTransport(options);
    transports[direction] = transport;
    watchTransport(direction, transport);
    return transport;
  };

  // --- Receiving -----------------------------------------------------------------------------------

  const consume = async ({ id: producerId }: ProducerInfo) => {
    const recv = transports.recv;
    if (closed || !recv || wanted.has(producerId)) return;
    wanted.add(producerId);
    try {
      const { consumer: info } = await request("consume", { producerId });
      if (closed || !wanted.has(producerId) || transports.recv !== recv) return;
      const consumer = await recv.consume({
        id: info.id,
        producerId,
        kind: info.kind,
        rtpParameters: info.rtpParameters as types.RtpParameters,
      });
      if (closed || !wanted.has(producerId)) return consumer.close();
      consumers.set(consumer.id, { consumer, participantId: info.participantId, source: info.source });
      // The server starts it paused so the first video frame comes once we are ready for it. A camera
      // is started by asking for its size instead (or left paused, for audio only).
      if (info.source === "camera") await askSize(consumer.id);
      else await request("resumeConsumer", { consumerId: consumer.id });
      publishStreams();
    } catch (error) {
      // Usually the sender left or replaced it meanwhile; sync() after a rejoin catches anything missed.
      wanted.delete(producerId);
      if (!closed) console.warn("Could not receive someone's media:", error);
    }
  };

  /** The size we want of a camera now: null for audio only. */
  const wantedSize = () => (quality.audioOnly ? null : quality.layer);

  /** Asks the server for a camera's size, if it differs from what was asked last. */
  const askSize = async (consumerId: string) => {
    const layer = wantedSize();
    if (asked.has(consumerId) && asked.get(consumerId) === layer) return;
    asked.set(consumerId, layer);
    try {
      await request("setConsumerLayer", { consumerId, layer });
    } catch (error) {
      // Gone meanwhile, or refused: ask again next time.
      asked.delete(consumerId);
      if (!closed) console.warn("Could not change a video's size:", error);
    }
  };

  /** Tells the page whose video isn't arriving for lack of bandwidth (audio only doesn't count). */
  const publishPaused = () => {
    if (closed) return;
    const paused = new Set<ParticipantId>();
    if (!quality.audioOnly)
      for (const [id, layer] of arriving) {
        const entry = consumers.get(id);
        if (layer === null && entry) paused.add(entry.participantId);
      }
    onVideoPaused(paused);
  };

  const dropConsumers = (
    keep: (entry: { consumer: types.Consumer; participantId: ParticipantId; source: MediaSource }) => boolean,
  ) => {
    let changed = false;
    for (const [id, entry] of consumers) {
      if (keep(entry)) continue;
      entry.consumer.close();
      consumers.delete(id);
      wanted.delete(entry.consumer.producerId);
      asked.delete(id);
      arriving.delete(id);
      changed = true;
    }
    if (changed) {
      publishStreams();
      publishPaused();
    }
  };

  // --- Sending -------------------------------------------------------------------------------------

  /** Microphone and camera tracks, by what they carry. */
  const sourceOf = (track: MediaStreamTrack): MediaSource => (track.kind === "audio" ? "mic" : "camera");

  const produce = async (send: types.Transport, track: MediaStreamTrack, source: MediaSource) => {
    const producer = await send.produce({
      track,
      // The camera in several sizes; everything else (microphone, screen) as it is.
      ...(source === "camera" && {
        encodings: SIMULCAST_ENCODINGS,
        codecOptions: { videoGoogleStartBitrate: 1000 },
      }),
      // The page owns its tracks (useLocalMedia, and the screen capture), and stops them itself.
      stopTracks: false,
      // Mute and camera-off are the tracks' `enabled` flag, set by the page. Without this, the producer
      // would switch a replaced track back on (it only knows its own pause state, which is never used).
      disableTrackOnPause: false,
      appData: { source },
    });
    if (closed) return producer.close();
    producers.get(source)?.close();
    producers.set(source, producer);
  };

  /** Closes our screen's producers here; the server's copies close with them or already have. */
  const closeShareProducers = () => {
    for (const source of ["screen", "screen-audio"] as const) {
      producers.get(source)?.close();
      producers.delete(source);
    }
  };

  return {
    get incomplete() {
      return incomplete;
    },

    async start(initial) {
      try {
        device = await Device.factory();
        await device.load({ routerRtpCapabilities: router as unknown as types.RtpCapabilities });
      } catch (error) {
        console.error("This browser cannot use the media server:", error);
        return fail(new Error(UNSUPPORTED, { cause: error }));
      }
      try {
        // Receive first, so the others appear as soon as possible.
        await createTransport("recv");
        const send = await createTransport("send");
        if (!send || closed) return;
        send.on("produce", ({ kind, rtpParameters, appData }, callback, errback) => {
          const source = appData.source as MediaSource;
          request("produce", { transportId: send.id, kind, source, rtpParameters: rtpParameters as MediasoupObject })
            .then(({ id }) => callback({ id }))
            .catch(errback);
        });
        started = true;
        for (const producer of [...initial, ...early.splice(0)]) void consume(producer);
        for (const track of stream.getTracks()) await produce(send, track, sourceOf(track));
      } catch (error) {
        if (closed) return;
        // Lost the signaling connection part-way: the page sets up a new session after rejoining.
        if (error instanceof RequestError && !socket.connected) {
          incomplete = true;
          return;
        }
        console.error("Setting up the call failed:", error);
        fail(new Error(SETUP_FAILED, { cause: error }));
      }
    },

    addProducer(producer) {
      if (closed) return;
      if (started) void consume(producer);
      else early.push(producer);
    },

    removeConsumer(consumerId) {
      if (closed) return;
      dropConsumers(({ consumer }) => consumer.id !== consumerId);
    },

    removeParticipant(id) {
      if (closed) return;
      dropConsumers(({ participantId }) => participantId !== id);
    },

    sync(current, nextRtc) {
      if (closed) return;
      rtc = nextRtc;
      const ids = new Set(current.map((p) => p.id));
      dropConsumers(({ consumer }) => ids.has(consumer.producerId));
      for (const id of [...wanted]) if (!ids.has(id)) wanted.delete(id);
      // Still setting up: receive these once it is done (repeats are ignored).
      if (started) for (const producer of current) void consume(producer);
      else early.push(...current);
      for (const direction of ["send", "recv"] as const) {
        transports[direction]?.updateIceServers({ iceServers: rtc.iceServers }).catch(() => {});
        if (watches[direction].recovery) restartIce(direction);
      }
    },

    replaceTracks(next) {
      if (closed) return;
      for (const track of next.getTracks()) {
        const producer = producers.get(sourceOf(track));
        if (!producer || producer.track === track) continue;
        producer
          .replaceTrack({ track })
          .catch((e: unknown) => console.warn(`Could not switch the ${track.kind} being sent`, e));
      }
    },

    async shareScreen(screen) {
      const send = transports.send;
      if (closed || !started || !send) throw new Error("The call is not connected yet.");
      closeShareProducers();
      const [video] = screen.getVideoTracks();
      const [audio] = screen.getAudioTracks();
      if (!video) throw new Error("Nothing was chosen to share.");
      // The picture first: the server takes the sound only with a picture.
      await produce(send, video, "screen");
      if (audio) await produce(send, audio, "screen-audio");
    },

    stopShare(tellServer) {
      if (closed) return;
      const sharing = producers.has("screen");
      closeShareProducers();
      if (sharing && tellServer)
        request("closeProducer", { source: "screen" }).catch((e: unknown) =>
          console.warn("Could not tell the server the share stopped:", e),
        );
    },

    setVideoQuality(next) {
      if (closed) return;
      quality = next;
      for (const [id, entry] of consumers) if (entry.source === "camera") void askSize(id);
      publishPaused();
    },

    layersChanged(consumerId, layer) {
      if (closed || !consumers.has(consumerId)) return;
      arriving.set(consumerId, layer);
      publishPaused();
    },

    destroy,
  };
}
