"use client";

import { useCallback, useRef } from "react";
import { Hand, MicrophoneSlash, VideoCameraSlash } from "@phosphor-icons/react";
import { REACTION_NAMES, ROLE_NAMES, type Participant, type ReactionEvent, type RoomId } from "@together/shared";

import { departureText, InviteLink, Status } from "./CallStatus";
import { useSocketContext } from "@/contexts/SocketContext";
import { useTileLayout } from "@/hooks/useTileLayout";
import classes from "@/styles/components/videoGrid.module.scss";

/** Space between tiles, in pixels (matches the stylesheet's gap). */
const GAP = 10;
/** A burst of reactions shows at most this many on one tile at once. */
const MAX_REACTIONS_PER_TILE = 6;

/** Where across the tile a reaction rises, from its ID, so a burst spreads out (20–75% from the left). */
const reactionLeft = (id: string) => 20 + ([...id].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 56);

/**
 * Everyone in the meeting, one tile each, sized to fill the screen: the others first, you last.
 * Alone, a tile with the invite link takes the others' place.
 */
const VideoGrid = ({ roomId }: { roomId: RoomId }) => {
  const ref = useRef<HTMLDivElement>(null);
  const { self, peers, media, stream, remoteStreams, activeSpeaker, lastLeft, reactions } = useSocketContext();
  const count = peers.length + 1 + (peers.length === 0 ? 1 : 0);
  const size = useTileLayout(ref, count, GAP);
  const speaker = media.canChooseSpeaker ? media.selected.audiooutput : null;
  // Your own tile follows your controls at once, without waiting for the server.
  const you: Participant | null = self && { ...self, audio: media.audioEnabled, video: media.videoEnabled };
  const reactionsOf = (id: string) => reactions.filter((r) => r.from === id).slice(-MAX_REACTIONS_PER_TILE);
  // The newest reaction, read out by screen readers.
  const latest = reactions.at(-1);
  const reactor = latest && (latest.from === self?.id ? "You" : peers.find((p) => p.id === latest.from)?.name);

  return (
    <div className={classes.grid} ref={ref} data-testid="video-grid">
      <div className={classes.visuallyHidden} role="status">
        {latest && reactor && `${reactor} reacted with ${REACTION_NAMES[latest.emoji]}`}
      </div>
      {size.width > 0 && (
        <>
          {peers.map((p) => (
            <Tile
              key={p.id}
              participant={p}
              stream={remoteStreams.get(p.id) ?? null}
              speaking={activeSpeaker === p.id && p.audio}
              sinkId={speaker}
              size={size}
              reactions={reactionsOf(p.id)}
            />
          ))}
          {peers.length === 0 && (
            <div className={`${classes.tile} ${classes.waiting}`} style={size}>
              <Status title={lastLeft ? departureText(lastLeft.name, lastLeft.reason) : "Waiting for others to join"}>
                {lastLeft && <p>Wait here for them to come back, or invite someone else.</p>}
                <InviteLink roomId={roomId} />
              </Status>
            </div>
          )}
          {you && (
            <Tile
              participant={you}
              stream={stream}
              self
              speaking={activeSpeaker === you.id && you.audio}
              sinkId={null}
              size={size}
              reactions={reactionsOf(you.id)}
            />
          )}
        </>
      )}
    </div>
  );
};

type TileProps = {
  participant: Participant;
  /** Their camera and microphone; null until it arrives from the media server. */
  stream: MediaStream | null;
  /** Your own tile: your preview, never played aloud. */
  self?: boolean;
  speaking: boolean;
  /** The speaker to play their audio through; null for the system default. */
  sinkId: string | null;
  size: { width: number; height: number };
  /** Their reactions on screen now, oldest first. */
  reactions: ReactionEvent[];
};

/**
 * One person: their video with their name, and whether they are muted, camera-off, reconnecting,
 * speaking or have their hand up, with their reactions rising over it.
 */
const Tile = ({ participant: p, stream, self = false, speaking, sinkId, size, reactions }: TileProps) => {
  // Streams can arrive before the <video> mounts; attach once both exist. The tile's <video> also
  // plays their audio, so it stays mounted while their camera is off.
  const attach = useCallback(
    (video: HTMLVideoElement | null) => {
      if (!video || !stream) return;
      if (video.srcObject !== stream) video.srcObject = stream;
      // "" is the system default. A speaker that has since been unplugged falls back to the default.
      if (!self && sinkId !== null) video.setSinkId(sinkId).catch(() => video.setSinkId("").catch(() => {}));
    },
    [stream, sinkId, self],
  );
  const testId = (name: string) => (self ? undefined : name);

  return (
    <div
      className={`${classes.tile} ${speaking ? classes.speaking : ""}`}
      style={size}
      data-testid={self ? "self-tile" : "tile"}
      data-participant={p.id}
      data-speaking={speaking}
      aria-label={self ? "You" : p.name}
    >
      {stream ? (
        <video playsInline autoPlay muted={self} ref={attach} />
      ) : (
        <div className={classes.connecting}>Connecting…</div>
      )}
      {/* Camera off: say so instead of showing a black picture. */}
      {!p.video && (
        <div className={classes.cameraOff} data-testid={testId("remote-camera-off")}>
          <VideoCameraSlash weight="bold" aria-hidden />
          <span>{self ? "Camera off" : `${p.name}'s camera is off`}</span>
        </div>
      )}
      {p.hand !== null && (
        <span className={classes.hand} data-testid="hand-raised" title={self ? "Your hand is raised" : "Hand raised"}>
          <Hand weight="fill" aria-hidden />
          <span className={classes.visuallyHidden}>{self ? "Your hand is raised" : `${p.name} raised their hand`}</span>
        </span>
      )}
      {reactions.map((r) => (
        <span
          key={r.id}
          className={classes.reaction}
          style={{ left: `${reactionLeft(r.id)}%` }}
          data-testid="reaction"
          aria-hidden
        >
          {r.emoji}
        </span>
      ))}
      <span className={classes.nameTag}>
        {!p.audio && (
          <span
            className={classes.muted}
            title={self ? "You are muted" : `${p.name} is muted`}
            data-testid={testId("remote-muted")}
          >
            <MicrophoneSlash weight="bold" aria-hidden />
            <span className={classes.visuallyHidden}>{self ? "You are muted" : `${p.name} is muted`}</span>
          </span>
        )}
        <span data-testid={testId("remote-name")}>{self ? `${p.name} (you)` : p.name}</span>
        {p.role !== "participant" && (
          <span className={classes.role} data-testid={testId("remote-role")}>
            {ROLE_NAMES[p.role]}
          </span>
        )}
        {p.connection === "reconnecting" && (
          <span className={classes.reconnecting} data-testid={testId("remote-reconnecting")}>
            · reconnecting…
          </span>
        )}
      </span>
    </div>
  );
};

export default VideoGrid;
