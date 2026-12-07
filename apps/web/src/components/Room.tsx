"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { motion } from "motion/react";
import {
  ArrowClockwise,
  Check,
  CopySimple,
  House,
  MicrophoneSlash,
  SignIn,
  VideoCameraSlash,
} from "@phosphor-icons/react";
import type { RoomId } from "@together/shared";

import CallNotice from "./CallNotice";
import MediaNotice from "./MediaNotice";
import VideoController from "./VideoController";
import { useSocketContext, type RoomError } from "@/contexts/SocketContext";
import classes from "@/styles/components/room.module.scss";
import grid from "@/styles/layout/grid.module.scss";

/** The meeting page: joins the room once the camera is on and shows the call, or why there is none yet. */
const Room = ({ roomId }: { roomId: RoomId }) => {
  const { media, endedRoom, joinRoom, leaveRoom, clearEnded } = useSocketContext();
  const { status: mediaStatus, retry: startCamera } = media;
  const ended = endedRoom === roomId;
  const cameraReady = mediaStatus === "ready";

  // Hanging up turns the camera off; entering a meeting again turns it back on.
  useEffect(() => {
    if (mediaStatus === "stopped" && !ended) startCamera();
  }, [mediaStatus, ended, startCamera]);

  // Forget the hang-up when this page closes, so opening the same link later joins again.
  useEffect(() => clearEnded, [roomId, clearEnded]);

  // Join once the camera is on; leave when this page closes. Both are safe to repeat.
  useEffect(() => {
    if (!cameraReady || ended) return;
    joinRoom(roomId);
    return leaveRoom;
  }, [roomId, cameraReady, ended, joinRoom, leaveRoom]);

  return <div className={grid.gridContainer}>{ended ? <Ended /> : <Call roomId={roomId} />}</div>;
};

/** Shown after you hang up, like the "You left the meeting" screen in other meeting apps. */
const Ended = () => {
  const { clearEnded: rejoin } = useSocketContext();
  return (
    <div className={classes.userVideo}>
      <Status title="You left the meeting">
        <button className="btn-white" onClick={rejoin}>
          <span>Rejoin</span>
          <SignIn weight="bold" />
        </button>
        <HomeLink />
      </Status>
    </div>
  );
};

const LEFT_MESSAGES = {
  left: "The other person left",
  disconnected: "The other person lost their connection",
} as const;

const NOT_FOUND = {
  title: "This meeting doesn't exist",
  text: "Check the link you were sent, or start a new meeting from the start page.",
  canRetry: false,
};

/** Why joining failed, as the page explains it. */
const JOIN_PROBLEMS: Record<RoomError, { title: string; text: string; canRetry: boolean }> = {
  "room-full": {
    title: "This meeting is full",
    text: "Calls are one-to-one for now, and two people are already here.",
    canRetry: true,
  },
  "not-found": NOT_FOUND,
  "invalid-room": NOT_FOUND,
  "invalid-token": {
    title: "Couldn't let you into this meeting",
    text: "Your permission to join ran out before you got in. Try again.",
    canRetry: true,
  },
  "rate-limited": {
    title: "Too many attempts",
    text: "This network has asked for too many meetings that don't exist. Wait a few minutes, then try again.",
    canRetry: true,
  },
  offline: { title: "Can't reach the server", text: "Check your connection, then try again.", canRetry: true },
};

const Call = ({ roomId }: { roomId: RoomId }) => {
  const constraintsRef = useRef<HTMLDivElement>(null);
  const { media, stream, room, serverOnline, remote, remoteStream, remoteLeft, callState, callError, joinRoom } =
    useSocketContext();
  const joined = room.status === "joined";

  const speaker = media.canChooseSpeaker ? media.selected.audiooutput : null;
  // Streams can arrive before this page renders its <video> elements; attach each once both exist.
  const showRemote = useCallback(
    (video: HTMLVideoElement | null) => {
      if (!video || !remoteStream) return;
      video.srcObject = remoteStream;
      // "" is the system default. A speaker that has since been unplugged falls back to the default.
      if (speaker !== null) video.setSinkId(speaker).catch(() => video.setSinkId("").catch(() => {}));
    },
    [remoteStream, speaker],
  );
  // The same stream the call sends, so the preview always shows what the other side sees.
  const showSelf = useCallback(
    (video: HTMLVideoElement | null) => {
      if (video && stream) video.srcObject = stream;
    },
    [stream],
  );

  const tryAgain = (
    <button className="btn-white" onClick={() => joinRoom(roomId)}>
      <span>Try again</span>
      <ArrowClockwise weight="bold" />
    </button>
  );

  let status: ReactNode = null;
  if (callError)
    status = null; // CallNotice explains it
  else if (media.status === "error") status = <Status title="Your camera is needed to join" />;
  else if (media.status !== "ready") status = <Status title="Starting your camera…" />;
  else if (room.status === "error") {
    const problem = JOIN_PROBLEMS[room.error];
    status = (
      <Status title={problem.title}>
        <p>{problem.text}</p>
        {problem.canRetry && tryAgain}
        {room.error !== "offline" && <HomeLink />}
      </Status>
    );
  } else if (!joined) status = <Status title="Joining…" />;
  else if (!remote && remoteLeft)
    status = (
      <Status title={LEFT_MESSAGES[remoteLeft]}>
        <p>Wait here for them to come back, or invite someone else.</p>
        <InviteLink roomId={roomId} />
      </Status>
    );
  else if (!remote)
    status = (
      <Status title="Waiting for someone to join">
        <InviteLink roomId={roomId} />
      </Status>
    );
  else if (!remoteStream) status = <Status title="Connecting…" />;

  return (
    <>
      <MediaNotice />
      <CallNotice />
      {joined && !callError && (!serverOnline || callState === "reconnecting") && (
        <div className={classes.banner} role="status">
          <span className={classes.spinner} aria-hidden />
          {/* The call goes directly between browsers, so it keeps running while the server is away. */}
          {!serverOnline
            ? "Lost the connection to the server. Reconnecting…"
            : "Connection to the other person lost. Reconnecting…"}
        </div>
      )}
      <motion.div className={classes.userVideo} ref={constraintsRef}>
        {remoteStream && !callError ? <video playsInline ref={showRemote} autoPlay /> : status}
        {remoteStream && !callError && remote && (
          <>
            {/* They turned their camera off: say so instead of showing a black picture. */}
            {!remote.video && (
              <div className={classes.cameraOff} data-testid="remote-camera-off">
                <VideoCameraSlash weight="bold" aria-hidden />
                <span>{remote.name}&apos;s camera is off</span>
              </div>
            )}
            <span className={classes.nameTag}>
              {!remote.audio && (
                <span className={classes.remoteMuted} title={`${remote.name} is muted`} data-testid="remote-muted">
                  <MicrophoneSlash weight="bold" aria-hidden />
                  <span className={classes.visuallyHidden}>{remote.name} is muted</span>
                </span>
              )}
              <span data-testid="remote-name">{remote.name}</span>
              {remote.connection === "reconnecting" && (
                <span className={classes.reconnecting} data-testid="remote-reconnecting">
                  · reconnecting…
                </span>
              )}
            </span>
          </>
        )}
      </motion.div>
      <motion.div className={classes.myVideo} animate={{ x: -10, y: -10 }} drag={true} dragConstraints={constraintsRef}>
        {stream && <video playsInline muted ref={showSelf} autoPlay />}
        {stream && !media.videoEnabled && (
          <div className={classes.cameraOff}>
            <VideoCameraSlash weight="bold" aria-hidden />
            <span>Camera off</span>
          </div>
        )}
        {stream && !media.audioEnabled && (
          <span className={classes.mutedBadge} title="You are muted">
            <MicrophoneSlash weight="bold" aria-hidden />
            <span className={classes.visuallyHidden}>Muted</span>
          </span>
        )}
      </motion.div>

      {joined && <VideoController constraintsRef={constraintsRef} />}
    </>
  );
};

const Status = ({ title, children }: { title: string; children?: ReactNode }) => (
  <div className={classes.status} role="status">
    <h2>{title}</h2>
    {children}
  </div>
);

const HomeLink = () => (
  <Link className={classes.homeLink} href="/">
    <House weight="bold" aria-hidden />
    <span>Back to the start page</span>
  </Link>
);

const InviteLink = ({ roomId }: { roomId: RoomId }) => {
  const [copied, setCopied] = useState(false);
  const link = `${window.location.origin}/room/${roomId}`;

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <>
      <p>Send this link to the person you want to talk to:</p>
      <div className={classes.invite} data-testid="invite-link">
        {link}
      </div>
      <button
        className="btn-white"
        onClick={() =>
          navigator.clipboard.writeText(link).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
      >
        <span>{copied ? "Copied" : "Copy link"}</span>
        {copied ? <Check weight="bold" /> : <CopySimple weight="bold" />}
      </button>
    </>
  );
};

export default Room;
