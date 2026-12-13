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

import { Device } from "mediasoup-client";
import type { types } from "mediasoup-client";
import type { Socket } from "socket.io-client";
import type {
  ClientToServerEvents,
  MediaKind,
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
  /** Everyone's media as it now stands, one stream per person; called on every change. */
  onStreams: (streams: Map<ParticipantId, MediaStream>) => void;
  onStateChange: (state: CallState) => void;
  /** Called at most once: the call cannot go on. The session is closed by then. */
  onError: (error: Error) => void;
};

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
  /** Close everything. Safe to call more than once; no callbacks run afterwards. */
  destroy: () => void;
};

/** A media request the server answered with an error, or did not answer. */
class RequestError extends Error {}

type MediaRequest = "createTransport" | "connectTransport" | "produce" | "consume" | "resumeConsumer" | "restartIce";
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
  onError,
}: MediaSessionOptions): MediaSession {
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
  const producers = new Map<MediaKind, types.Producer>();
  /** By consumer ID. */
  const consumers = new Map<string, { consumer: types.Consumer; participantId: ParticipantId }>();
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

  /** Everyone's tracks, one stream per person, once the receiving connection is up. */
  const publishStreams = () => {
    if (closed || !watches.recv.everConnected) return;
    const tracks = new Map<ParticipantId, MediaStreamTrack[]>();
    for (const { consumer, participantId } of consumers.values()) {
      tracks.set(participantId, [...(tracks.get(participantId) ?? []), consumer.track]);
    }
    onStreams(new Map([...tracks].map(([id, list]) => [id, new MediaStream(list)])));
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
      consumers.set(consumer.id, { consumer, participantId: info.participantId });
      // The server starts it paused so the first video frame comes once we are ready for it.
      await request("resumeConsumer", { consumerId: consumer.id });
      publishStreams();
    } catch (error) {
      // Usually the sender left or replaced it meanwhile; sync() after a rejoin catches anything missed.
      wanted.delete(producerId);
      if (!closed) console.warn("Could not receive someone's media:", error);
    }
  };

  const dropConsumers = (keep: (entry: { consumer: types.Consumer; participantId: ParticipantId }) => boolean) => {
    let changed = false;
    for (const [id, entry] of consumers) {
      if (keep(entry)) continue;
      entry.consumer.close();
      consumers.delete(id);
      wanted.delete(entry.consumer.producerId);
      changed = true;
    }
    if (changed) publishStreams();
  };

  // --- Sending -------------------------------------------------------------------------------------

  const produce = async (send: types.Transport, track: MediaStreamTrack) => {
    const producer = await send.produce({
      track,
      // The page owns the camera and microphone (useLocalMedia), and keeps them across calls.
      stopTracks: false,
      // Mute and camera-off are the tracks' `enabled` flag, set by the page. Without this, the producer
      // would switch a replaced track back on (it only knows its own pause state, which is never used).
      disableTrackOnPause: false,
      appData: {},
    });
    if (closed) return producer.close();
    producers.set(track.kind as MediaKind, producer);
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
        send.on("produce", ({ kind, rtpParameters }, callback, errback) => {
          request("produce", { transportId: send.id, kind, rtpParameters: rtpParameters as MediasoupObject })
            .then(({ id }) => callback({ id }))
            .catch(errback);
        });
        started = true;
        for (const producer of [...initial, ...early.splice(0)]) void consume(producer);
        for (const track of stream.getTracks()) await produce(send, track);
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
        const producer = producers.get(track.kind as MediaKind);
        if (!producer || producer.track === track) continue;
        producer
          .replaceTrack({ track })
          .catch((e: unknown) => console.warn(`Could not switch the ${track.kind} being sent`, e));
      }
    },

    destroy,
  };
}
