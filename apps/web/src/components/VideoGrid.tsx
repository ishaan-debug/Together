"use client";

import { useCallback, useEffect } from "react";
import { Hand, MicrophoneSlash, MonitorArrowUp, VideoCameraSlash, WifiLow, WifiMedium } from "@phosphor-icons/react";
import {
  REACTION_NAMES,
  ROLE_NAMES,
  type NetworkQuality,
  type Participant,
  type ReactionEvent,
  type RoomId,
} from "@together/shared";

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
 * Alone, a tile with the invite link takes the others' place. While someone presents, their screen
 * fills the main area and the tiles move to a strip beside it (below it on a tall screen).
 */
const VideoGrid = ({ roomId }: { roomId: RoomId }) => {
  const {
    self,
    peers,
    media,
    stream,
    remoteStreams,
    activeSpeaker,
    lastLeft,
    reactions,
    screen,
    videoPaused,
    audioOnly,
    setTileHeight,
  } = useSocketContext();
  const presenter = screen ? null : (peers.find((p) => p.presenting) ?? null);
  const presenting = screen !== null || presenter !== null;
  const inviteTile = peers.length === 0 && !presenting;
  const count = peers.length + 1 + (inviteTile ? 1 : 0);
  const [ref, size] = useTileLayout(count, GAP);
  // Receive each camera in the size the tiles need (small tiles in a strip, large ones alone).
  useEffect(() => {
    if (size.height > 0) setTileHeight(size.height);
  }, [size.height, setTileHeight]);
  /** Why someone's video isn't showing although their camera is on, if it isn't. */
  const videoNote = (p: Participant) =>
    !p.video
      ? null
      : audioOnly
        ? "Video off: audio only"
        : videoPaused.has(p.id)
          ? "Video paused: weak connection"
          : null;
  const speaker = media.canChooseSpeaker ? media.selected.audiooutput : null;
  // Your own tile follows your controls at once, without waiting for the server.
  const you: Participant | null = self && { ...self, audio: media.audioEnabled, video: media.videoEnabled };
  const reactionsOf = (id: string) => reactions.filter((r) => r.from === id).slice(-MAX_REACTIONS_PER_TILE);
  // The newest reaction, read out by screen readers.
  const latest = reactions.at(-1);
  const reactor = latest && (latest.from === self?.id ? "You" : peers.find((p) => p.id === latest.from)?.name);

  const tiles = size.width > 0 && (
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
          videoNote={videoNote(p)}
        />
      ))}
      {inviteTile && (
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
  );

  const announcement = (
    <div className={classes.visuallyHidden} role="status">
      {latest && reactor && `${reactor} reacted with ${REACTION_NAMES[latest.emoji]}`}
    </div>
  );

  if (!presenting)
    return (
      <div className={classes.grid} ref={ref} data-testid="video-grid">
        {announcement}
        {tiles}
      </div>
    );

  return (
    <div className={classes.presenting} data-testid="video-grid">
      {announcement}
      <Presentation presenter={presenter} sinkId={speaker} />
      <div className={`${classes.grid} ${classes.strip}`} ref={ref}>
        {tiles}
      </div>
    </div>
  );
};

/**
 * The shared screen, large: someone else's (`presenter`), with its sound, or while you present, a
 * note saying so with a way to stop (showing your own screen back to you would repeat it endlessly).
 */
const Presentation = ({ presenter, sinkId }: { presenter: Participant | null; sinkId: string | null }) => {
  const { remoteScreens, stopShare } = useSocketContext();
  const stream = presenter ? (remoteScreens.get(presenter.id) ?? null) : null;
  const attach = useCallback(
    (video: HTMLVideoElement | null) => {
      if (!video || !stream) return;
      if (video.srcObject !== stream) video.srcObject = stream;
      if (sinkId !== null) video.setSinkId(sinkId).catch(() => video.setSinkId("").catch(() => {}));
    },
    [stream, sinkId],
  );

  if (!presenter)
    return (
      <div className={classes.stage} data-testid="presentation" aria-label="Your presentation">
        <div className={classes.selfPresenting}>
          <MonitorArrowUp weight="bold" aria-hidden />
          <p>You&apos;re presenting to everyone</p>
          <button className="btn-white" onClick={stopShare}>
            Stop presenting
          </button>
        </div>
      </div>
    );

  return (
    <div className={classes.stage} data-testid="presentation" aria-label={`${presenter.name}'s screen`}>
      {stream ? (
        <video playsInline autoPlay ref={attach} />
      ) : (
        <div className={classes.connecting}>Connecting to {presenter.name}&apos;s screen…</div>
      )}
      <span className={classes.nameTag}>
        <MonitorArrowUp weight="bold" aria-hidden />
        <span>{presenter.name} is presenting</span>
      </span>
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
  /** Shown over the tile when their camera is on but its video isn't coming to you (and why). */
  videoNote?: string | null;
};

const NETWORK_TEXT: Record<Exclude<NetworkQuality, "good">, string> = {
  weak: "weak connection",
  poor: "poor connection",
};

/** A small signal icon when someone's connection is weak or poor; nothing when it's good. */
export const NetworkIcon = ({ quality, who }: { quality: NetworkQuality; who: string }) => {
  if (quality === "good") return null;
  const text = `${who === "You" ? "Your" : `${who}'s`} ${NETWORK_TEXT[quality]}`;
  return (
    <span className={quality === "poor" ? classes.networkPoor : classes.networkWeak} title={text} data-testid="network">
      {quality === "poor" ? <WifiLow weight="bold" aria-hidden /> : <WifiMedium weight="bold" aria-hidden />}
      <span className={classes.visuallyHidden}>{text}</span>
    </span>
  );
};

/**
 * One person: their video with their name, and whether they are muted, camera-off, reconnecting,
 * speaking or have their hand up, with their reactions rising over it.
 */
const Tile = ({ participant: p, stream, self = false, speaking, sinkId, size, reactions, videoNote }: TileProps) => {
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
      {videoNote && (
        <div className={classes.cameraOff} data-testid="video-note">
          <WifiLow weight="bold" aria-hidden />
          <span>{videoNote}</span>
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
        {p.presenting && (
          <span className={classes.presentingIcon} title={self ? "You are presenting" : `${p.name} is presenting`}>
            <MonitorArrowUp weight="bold" aria-hidden />
            <span className={classes.visuallyHidden}>{self ? "You are presenting" : `${p.name} is presenting`}</span>
          </span>
        )}
        <NetworkIcon quality={p.network} who={self ? "You" : p.name} />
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
