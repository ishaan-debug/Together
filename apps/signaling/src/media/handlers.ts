// Media requests from browsers: transports to the media server, and what goes over them.
//
// Each person has at most one send transport (their microphone and camera, one producer each) and
// one receive transport (a consumer for each microphone and camera of everyone else in the room).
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
  isMediasoupObject,
  type ConsumerInfo,
  type MediaError,
  type MediaKind,
  type MediaReply,
  type MediasoupObject,
  type ProducerInfo,
  type TransportDirection,
  type TransportInfo,
} from "@together/shared";
import type { types } from "mediasoup";

import { config } from "../config.js";
import type { AppSocket, Member } from "../rooms.js";
import { createWebRtcTransport, type ProducerData } from "./sfu.js";

/** One person's media on the server. */
export type MemberMedia = {
  send?: types.WebRtcTransport;
  recv?: types.WebRtcTransport;
  /** What their browser can play, sent with their receive transport. */
  rtpCapabilities?: types.RtpCapabilities;
  producers: Map<MediaKind, types.Producer>;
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
  members.flatMap((m) => [...m.sfu.producers.values()].map((p) => ({ id: p.id, participantId: m.id, kind: p.kind })));

type Deps = {
  /** Runs a task after this connection's earlier events (see rooms.ts). */
  inOrder: (task: () => void | Promise<void>) => void;
  /** Everyone else in the member's room. */
  others: (member: Member) => Member[];
  /** The member's current connection, or null while it is down. */
  socketOf: (member: Member) => AppSocket | null;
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

export function registerMediaHandlers(socket: AppSocket, { inOrder, others, socketOf }: Deps) {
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
        if (direction === "send") await transport.setMaxIncomingBitrate(config.media.maxIncomingBitrate);
        else media.rtpCapabilities = rtpCapabilities as types.RtpCapabilities;
        // Closing the old one closes what was on it; their "transportclose" handlers forget them.
        media[direction]?.close();
        media[direction] = transport;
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
    handle<{ transportId: string; kind: MediaKind; rtpParameters: MediasoupObject }, { id: string }>(
      "produce",
      async (member, { transportId, kind, rtpParameters }) => {
        const transport = transportOf(member, transportId);
        if (transport !== member.sfu.send || !isMediaKind(kind) || !isMediasoupObject(rtpParameters))
          return fail("invalid");
        const producer = await transport.produce<ProducerData>({
          kind,
          rtpParameters: rtpParameters as types.RtpParameters,
          appData: { participantId: member.id },
        });
        const media = member.sfu;
        if (media.closed || media.send !== transport) {
          producer.close();
          return fail("unknown-transport");
        }
        // Microphones go to the room's speaker observer (which drops them when they close). A muted
        // one is not passed on until it is turned on (see syncMicrophone in rooms.ts).
        if (kind === "audio") {
          if (!member.media.audio) await producer.pause();
          await member.router.appData.speakers?.addProducer({ producerId: producer.id });
        }
        // One microphone and one camera each: a new one replaces the old (whose copies then close).
        media.producers.get(kind)?.close();
        media.producers.set(kind, producer);
        producer.on("transportclose", () => {
          if (media.producers.get(kind) === producer) media.producers.delete(kind);
        });
        const info: ProducerInfo = { id: producer.id, participantId: member.id, kind };
        for (const other of others(member)) socketOf(other)?.emit("producerAdded", info);
        return { id: producer.id };
      },
    ),
  );

  socket.on(
    "consume",
    handle<{ producerId: string }, { consumer: ConsumerInfo }>("consume", async (member, { producerId }) => {
      if (!isMediaId(producerId)) return fail("invalid");
      const media = member.sfu;
      const { recv, rtpCapabilities } = media;
      if (!recv || !rtpCapabilities) return fail("unknown-transport");
      // Only what someone else in the same room is sending.
      const owner = others(member).find((m) => [...m.sfu.producers.values()].some((p) => p.id === producerId));
      if (!owner) return fail("unknown-producer");
      if (!member.router.canConsume({ producerId, rtpCapabilities })) return fail("failed");
      // Asking again for something already received replaces that copy.
      for (const existing of media.consumers.values()) {
        if (existing.producerId !== producerId) continue;
        existing.close();
        media.consumers.delete(existing.id);
      }

      // Paused until the browser has set it up, so its first video frame is not lost (see resumeConsumer).
      const consumer = await recv.consume({ producerId, rtpCapabilities, paused: true });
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
      return {
        consumer: {
          id: consumer.id,
          producerId,
          participantId: owner.id,
          kind: consumer.kind,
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
