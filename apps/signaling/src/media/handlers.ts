// Media requests from browsers: transports to the media server, and what goes over them.
//
// Each person has at most one send transport (their microphone and camera, one producer each) and
// one receive transport (a consumer for each microphone and camera of everyone else in the room). While
// someone shares their screen, they send it too ("screen", and "screen-audio" when the browser shares
// the tab's sound), and everyone else receives it. One person shares at a time: starting a share ends
// anyone else's (rooms.ts tells them).
// Every request acts only on the person's own transports, producers and consumers, and can only
// consume what someone in the same room is sending.
//
// Asking again replaces: a new transport closes the old one in that direction (and everything on
// it), and producing a kind again closes the earlier producer of that kind. So a browser that lost
// track of its media (a reload of its media code, a broken setup) can always start over, and nobody
// can pile up resources on the server.

import {
  isMediaId,
  isMediaKind,
  isMediaSource,
  isMediasoupObject,
  SHARE_SOURCES,
  SIMULCAST_LAYERS,
  SOURCE_KINDS,
  type ConsumerInfo,
  type MediaError,
  type MediaKind,
  type MediaReply,
  type MediaSource,
  type MediasoupObject,
  type ProducerInfo,
  type TransportDirection,
  type TransportInfo,
} from "@together/shared";
import type { types } from "mediasoup";

import { config } from "../config.js";
import type { AppSocket, Member } from "../rooms.js";
import { recordProducer } from "./recorder.js";
import { createWebRtcTransport, type ProducerData } from "./sfu.js";

/** One person's media on the server. */
export type MemberMedia = {
  send?: types.WebRtcTransport;
  recv?: types.WebRtcTransport;
  /** What their browser can play, sent with their receive transport. */
  rtpCapabilities?: types.RtpCapabilities;
  producers: Map<MediaSource, types.Producer>;
  /** By consumer ID. */
  consumers: Map<string, types.Consumer>;
  /** Set when they leave: anything created for them after that is closed at once. */
  closed: boolean;
};

export const newMemberMedia = (): MemberMedia => ({ producers: new Map(), consumers: new Map(), closed: false });

/** Closes someone's transports, and with them their producers and consumers. The others' copies follow. */
export function closeMemberMedia(media: MemberMedia) {
  media.closed = true;
  media.send?.close();
  media.recv?.close();
  media.send = media.recv = undefined;
  media.producers.clear();
  media.consumers.clear();
}

/** What the given members are sending, for someone joining their room. */
export const producersOf = (members: Member[]): ProducerInfo[] =>
  members.flatMap((m) =>
    [...m.sfu.producers].map(([source, p]) => ({ id: p.id, participantId: m.id, kind: p.kind, source })),
  );

/** Whether someone is sharing their screen. */
export const isSharing = (media: MemberMedia) => media.producers.has("screen");

/** How much someone may send: more while they share their screen. */
const allowedBitrate = (media: MemberMedia) =>
  config.media.maxIncomingBitrate + (isSharing(media) ? config.media.screenBitrate : 0);

const applyBitrate = (media: MemberMedia) =>
  media.send
    ?.setMaxIncomingBitrate(allowedBitrate(media))
    .catch((error: unknown) =>
      console.warn("Could not set a sending limit:", error instanceof Error ? error.message : error),
    );

/**
 * Stops some of someone's producers (everyone's copies close, and they are told with consumerClosed).
 * True if anything was being sent. Run inside rooms.ts's update, so the room hears they stopped presenting.
 */
export function closeSources(media: MemberMedia, sources: readonly MediaSource[]): boolean {
  let closed = false;
  for (const source of sources) {
    const producer = media.producers.get(source);
    if (!producer) continue;
    producer.close();
    media.producers.delete(source);
    closed = true;
  }
  if (closed) void applyBitrate(media);
  return closed;
}

type Deps = {
  /** Runs a task after this connection's earlier events (see rooms.ts). */
  inOrder: (task: () => void | Promise<void>) => void;
  /** Everyone else in the member's room. */
  others: (member: Member) => Member[];
  /** The member's current connection, or null while it is down. */
  socketOf: (member: Member) => AppSocket | null;
  /** Changes a member and tells their room if they look different (e.g. started presenting). */
  update: (member: Member, change: () => void) => boolean;
  /** The member started sharing their screen: end anyone else's share in the room. */
  shareStarted: (member: Member) => void;
};

class MediaRequestError extends Error {
  constructor(readonly code: MediaError) {
    super(code);
  }
}

const fail = (code: MediaError): never => {
  throw new MediaRequestError(code);
};

const asJson = (value: unknown) => value as MediasoupObject;

export function registerMediaHandlers(socket: AppSocket, { inOrder, others, socketOf, update, shareStarted }: Deps) {
  /** Runs a request for this connection's member, in order, and replies with its result or error. */
  const handle =
    <P, R extends object>(name: string, work: (member: Member, payload: Partial<P>) => Promise<R>) =>
    (payload: P, ack: unknown) =>
      inOrder(async () => {
        const reply = (result: MediaReply<R>) => (typeof ack === "function" ? ack(result) : undefined);
        const { member } = socket.data;
        if (!member) return reply({ ok: false, error: "not-in-room" });
        try {
          const result = await work(member, (payload ?? {}) as Partial<P>);
          reply({ ok: true, ...result });
        } catch (error) {
          if (error instanceof MediaRequestError) return reply({ ok: false, error: error.code });
          // mediasoup refused it: usually parameters it could not use, or something closed meanwhile.
          console.warn(`Media request ${name} failed:`, error instanceof Error ? error.message : error);
          reply({ ok: false, error: "failed" });
        }
      });

  const transportOf = (member: Member, id: unknown) => {
    const { send, recv } = member.sfu;
    if (!isMediaId(id)) return fail("invalid");
    if (send?.id === id) return send;
    if (recv?.id === id) return recv;
    return fail("unknown-transport");
  };

  socket.on(
    "createTransport",
    handle<{ direction: TransportDirection; rtpCapabilities?: MediasoupObject }, { transport: TransportInfo }>(
      "createTransport",
      async (member, { direction, rtpCapabilities }) => {
        if (direction !== "send" && direction !== "recv") return fail("invalid");
        if (direction === "recv" && !isMediasoupObject(rtpCapabilities)) return fail("invalid");
        const media = member.sfu;
        const transport = await createWebRtcTransport(member.router);
        if (media.closed) {
          transport.close();
          return fail("not-in-room");
        }
        if (direction === "recv") media.rtpCapabilities = rtpCapabilities as types.RtpCapabilities;
        // Closing the old one closes what was on it; their "transportclose" handlers forget them.
        media[direction]?.close();
        media[direction] = transport;
        if (direction === "send") await transport.setMaxIncomingBitrate(allowedBitrate(media));
        return {
          transport: {
            id: transport.id,
            iceParameters: asJson(transport.iceParameters),
            iceCandidates: transport.iceCandidates.map(asJson),
            dtlsParameters: asJson(transport.dtlsParameters),
          },
        };
      },
    ),
  );

  socket.on(
    "connectTransport",
    handle<{ transportId: string; dtlsParameters: MediasoupObject }, object>(
      "connectTransport",
      async (member, { transportId, dtlsParameters }) => {
        const transport = transportOf(member, transportId);
        if (!isMediasoupObject(dtlsParameters)) return fail("invalid");
        await transport.connect({ dtlsParameters: dtlsParameters as types.DtlsParameters });
        return {};
      },
    ),
  );

  socket.on(
    "produce",
    handle<
      { transportId: string; kind: MediaKind; source: MediaSource; rtpParameters: MediasoupObject },
      { id: string }
    >("produce", async (member, { transportId, kind, source, rtpParameters }) => {
      const transport = transportOf(member, transportId);
      if (
        transport !== member.sfu.send ||
        !isMediaKind(kind) ||
        !isMediaSource(source) ||
        SOURCE_KINDS[source] !== kind ||
        !isMediasoupObject(rtpParameters)
      )
        return fail("invalid");
      // A share's sound comes with its picture, never alone.
      if (source === "screen-audio" && !isSharing(member.sfu)) return fail("invalid");
      const producer = await transport.produce<ProducerData>({
        kind,
        rtpParameters: rtpParameters as types.RtpParameters,
        appData: { participantId: member.id, source },
      });
      const media = member.sfu;
      if (media.closed || media.send !== transport) {
        producer.close();
        return fail("unknown-transport");
      }
      // Microphones go to the room's speaker and level observers (which drop them when they close); a shared
      // tab's sound does not, so playing a video does not make the presenter the speaker. A muted
      // microphone is not passed on until it is turned on (see syncMicrophone in rooms.ts).
      if (source === "mic") {
        if (!member.media.audio) await producer.pause();
        await member.router.appData.speakers?.addProducer({ producerId: producer.id });
        await member.router.appData.levels?.addProducer({ producerId: producer.id });
      }
      // One of each source: a new one replaces the old (whose copies then close).
      update(member, () => {
        media.producers.get(source)?.close();
        media.producers.set(source, producer);
      });
      producer.on("transportclose", () => {
        if (media.producers.get(source) !== producer) return;
        update(member, () => media.producers.delete(source));
        if (source === "screen") void applyBitrate(media);
      });
      if (source === "screen") {
        void applyBitrate(media);
        // One share at a time: this one takes over.
        shareStarted(member);
      }
      // Recorded from now if the meeting is being recorded.
      recordProducer(member.roomId, producer, { participantId: member.id, name: member.name, source });
      const info: ProducerInfo = { id: producer.id, participantId: member.id, kind, source };
      for (const other of others(member)) socketOf(other)?.emit("producerAdded", info);
      return { id: producer.id };
    }),
  );

  socket.on(
    "closeProducer",
    handle<{ source: MediaSource }, object>("closeProducer", async (member, { source }) => {
      if (!isMediaSource(source)) return fail("invalid");
      // Ending a share ends its picture and its sound together.
      update(member, () => closeSources(member.sfu, SHARE_SOURCES.includes(source) ? SHARE_SOURCES : [source]));
      return {};
    }),
  );

  socket.on(
    "consume",
    handle<{ producerId: string }, { consumer: ConsumerInfo }>("consume", async (member, { producerId }) => {
      if (!isMediaId(producerId)) return fail("invalid");
      const media = member.sfu;
      const { recv, rtpCapabilities } = media;
      if (!recv || !rtpCapabilities) return fail("unknown-transport");
      // Only what someone else in the same room is sending.
      let owner: Member | undefined;
      let source: MediaSource | undefined;
      for (const m of others(member))
        for (const [s, p] of m.sfu.producers)
          if (p.id === producerId) {
            owner = m;
            source = s;
          }
      if (!owner || !source) return fail("unknown-producer");
      if (!member.router.canConsume({ producerId, rtpCapabilities })) return fail("failed");
      // Asking again for something already received replaces that copy.
      for (const existing of media.consumers.values()) {
        if (existing.producerId !== producerId) continue;
        existing.close();
        media.consumers.delete(existing.id);
      }

      // Paused until the browser has set it up, so its first video frame is not lost (see resumeConsumer).
      // A camera starts at the middle size; the page then asks for the size its tiles need.
      const consumer = await recv.consume({
        producerId,
        rtpCapabilities,
        paused: true,
        preferredLayers: { spatialLayer: Math.floor(SIMULCAST_LAYERS / 2) },
      });
      if (media.closed || media.recv !== recv) {
        consumer.close();
        return fail("unknown-transport");
      }
      media.consumers.set(consumer.id, consumer);
      const forget = () => media.consumers.delete(consumer.id);
      consumer.on("transportclose", forget);
      // The sender left or replaced it: tell this person to remove it.
      consumer.on("producerclose", () => {
        forget();
        socketOf(member)?.emit("consumerClosed", { consumerId: consumer.id });
      });
      // The size arriving changed: the server drops to a smaller one, or to none, when this person's
      // connection can't carry it, and goes back up when it can. Their page shows video as paused at none.
      if (consumer.type === "simulcast")
        consumer.on("layerschange", (layers) =>
          socketOf(member)?.emit("consumerLayers", { consumerId: consumer.id, layer: layers?.spatialLayer ?? null }),
        );
      return {
        consumer: {
          id: consumer.id,
          producerId,
          participantId: owner.id,
          kind: consumer.kind,
          source,
          rtpParameters: asJson(consumer.rtpParameters),
        },
      };
    }),
  );

  socket.on(
    "resumeConsumer",
    handle<{ consumerId: string }, object>("resumeConsumer", async (member, { consumerId }) => {
      if (!isMediaId(consumerId)) return fail("invalid");
      const consumer = member.sfu.consumers.get(consumerId) ?? fail("unknown-consumer");
      await consumer.resume();
      return {};
    }),
  );

  socket.on(
    "setConsumerLayer",
    handle<{ consumerId: string; layer: number | null }, object>(
      "setConsumerLayer",
      async (member, { consumerId, layer }) => {
        if (!isMediaId(consumerId)) return fail("invalid");
        if (layer !== null && !(Number.isInteger(layer) && layer! >= 0 && layer! < SIMULCAST_LAYERS))
          return fail("invalid");
        const consumer = member.sfu.consumers.get(consumerId) ?? fail("unknown-consumer");
        // Sizes are for video; audio always flows.
        if (consumer.kind !== "video") return {};
        // Audio only: nothing is sent for it until it is asked for again.
        if (layer === null || layer === undefined) {
          await consumer.pause();
          return {};
        }
        if (consumer.type === "simulcast") await consumer.setPreferredLayers({ spatialLayer: layer });
        if (consumer.paused) await consumer.resume();
        return {};
      },
    ),
  );

  socket.on(
    "restartIce",
    handle<{ transportId: string }, { iceParameters: MediasoupObject }>(
      "restartIce",
      async (member, { transportId }) => {
        const transport = transportOf(member, transportId);
        return { iceParameters: asJson(await transport.restartIce()) };
      },
    ),
  );
}
