"use client";

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import Link from "next/link";
import { ArrowClockwise, House, SignIn } from "@phosphor-icons/react";
import type { RoomId } from "@together/shared";

import CallNotice from "./CallNotice";
import { departureText, Status } from "./CallStatus";
import MediaNotice from "./MediaNotice";
import VideoController from "./VideoController";
import VideoGrid from "./VideoGrid";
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

  // The control bar can be dragged anywhere on the page.
  const pageRef = useRef<HTMLDivElement>(null);
  return (
    <div className={grid.gridContainer} ref={pageRef}>
      {ended ? <Ended /> : <Call roomId={roomId} pageRef={pageRef} />}
    </div>
  );
};

/** Shown after you hang up, like the "You left the meeting" screen in other meeting apps. */
const Ended = () => {
  const { clearEnded: rejoin } = useSocketContext();
  return (
    <div className={`${classes.stage} ${classes.idle}`}>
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

const NOT_FOUND = {
  title: "This meeting doesn't exist",
  text: "Check the link you were sent, or start a new meeting from the start page.",
  canRetry: false,
};

/** Why joining failed, as the page explains it. */
const JOIN_PROBLEMS: Record<
  RoomError,
  (limit?: number, by?: string) => { title: string; text: string; canRetry: boolean }
> = {
  "room-full": (limit) => ({
    title: "This meeting is full",
    text: limit
      ? `It holds ${limit} people, and they are all here. Try again when someone leaves.`
      : "Try again when someone leaves.",
    canRetry: true,
  }),
  "not-found": () => NOT_FOUND,
  "invalid-room": () => NOT_FOUND,
  "invalid-token": () => ({
    title: "Couldn't let you into this meeting",
    text: "Your permission to join ran out before you got in. Try again.",
    canRetry: true,
  }),
  "rate-limited": () => ({
    title: "Too many attempts",
    text: "This network has asked for too many meetings that don't exist. Wait a few minutes, then try again.",
    canRetry: true,
  }),
  offline: () => ({ title: "Can't reach the server", text: "Check your connection, then try again.", canRetry: true }),
  locked: () => ({
    title: "This meeting is locked",
    text: "The host isn't letting anyone new in. Ask them to unlock it, then try again.",
    canRetry: true,
  }),
  removed: (_limit, by) => ({
    title: "You were removed from the meeting",
    text: by ? `${by} removed you from this meeting.` : "A host or moderator removed you from this meeting.",
    canRetry: false,
  }),
  denied: (_limit, by) => ({
    title: "You weren't let in",
    text: `${by ?? "The host"} didn't let you into this meeting. You can ask again.`,
    canRetry: true,
  }),
  "server-full": () => ({
    title: "The service is busy",
    text: "Too many people are in meetings right now. Try again in a few minutes.",
    canRetry: true,
  }),
  "too-fast": () => ({
    title: "Too many attempts",
    text: "This page tried to join too many times in a short while. Wait a minute, then try again.",
    canRetry: true,
  }),
  "waiting-full": () => ({
    title: "Too many people are waiting",
    text: "Lots of people are already asking to join this meeting. Try again in a moment.",
    canRetry: true,
  }),
};

const Call = ({ roomId, pageRef }: { roomId: RoomId; pageRef: RefObject<HTMLDivElement | null> }) => {
  const { media, room, serverOnline, callState, callError, joinRoom } = useSocketContext();
  const joined = room.status === "joined";

  let status: ReactNode = null;
  if (callError)
    status = <span />; // an empty stage: CallNotice explains what happened
  else if (media.status === "error") status = <Status title="Your camera is needed to join" />;
  else if (media.status !== "ready") status = <Status title="Starting your camera…" />;
  else if (room.status === "error") {
    const problem = JOIN_PROBLEMS[room.error](room.limit, room.by);
    status = (
      <Status title={problem.title}>
        <p>{problem.text}</p>
        {problem.canRetry && (
          <button className="btn-white" onClick={() => joinRoom(roomId)}>
            <span>Try again</span>
            <ArrowClockwise weight="bold" />
          </button>
        )}
        {room.error !== "offline" && <HomeLink />}
      </Status>
    );
  } else if (room.status === "waiting")
    status = (
      <Status title="Asking to join…">
        <span className={classes.spinner} aria-hidden data-testid="waiting-room" />
        <p>You&apos;ll join as soon as the host or a moderator lets you in.</p>
        {!serverOnline && <p>Lost the connection to the server. Reconnecting…</p>}
        <HomeLink />
      </Status>
    );
  else if (!joined) status = <Status title="Joining…" />;

  return (
    <>
      <MediaNotice />
      <CallNotice />
      {joined && !callError && (
        <div className={classes.notices}>
          <RecordingIndicator />
          {(!serverOnline || callState === "reconnecting") && (
            <div className={classes.banner} role="status">
              <span className={classes.spinner} aria-hidden />
              {/* Media has its own connection to the media server, so the call keeps running while signaling is away. */}
              {!serverOnline
                ? "Lost the connection to the server. Reconnecting…"
                : "The call's connection was interrupted. Reconnecting…"}
            </div>
          )}
          <DepartureNotice />
          <HandNotice />
          <ModerationNotice />
        </div>
      )}
      <div className={`${classes.stage} ${status ? classes.idle : ""}`}>{status ?? <VideoGrid roomId={roomId} />}</div>
      {joined && <VideoController constraintsRef={pageRef} />}
    </>
  );
};

/**
 * A notice shown for a few seconds after something happens. Each event is a new object, so the same
 * text happening again shows again.
 */
const TimedNotice = ({ event, text, className }: { event: object | null; text: string; className?: string }) => {
  // The event that has been shown long enough.
  const [expired, setExpired] = useState<object | null>(null);
  useEffect(() => {
    if (!event) return;
    const timer = setTimeout(() => setExpired(event), 5000);
    return () => clearTimeout(timer);
  }, [event]);
  if (!event || event === expired) return null;
  return (
    <div className={`${classes.notice} ${className ?? ""}`} role="status">
      {text}
    </div>
  );
};

/** "Alice left", while others are still here (alone, the waiting tile says it). */
const DepartureNotice = () => {
  const { lastLeft, peers } = useSocketContext();
  const event = peers.length > 0 ? lastLeft : null;
  return <TimedNotice event={event} text={event ? departureText(event.name, event.reason) : ""} />;
};

/** "Alice raised their hand". */
const HandNotice = () => {
  const { lastHand } = useSocketContext();
  return (
    <TimedNotice
      event={lastHand}
      text={lastHand ? `${lastHand.name} raised their hand` : ""}
      className={classes.handNotice}
    />
  );
};

/** "Alice muted you", "Alice made you a moderator", "Alice locked the meeting". */
const ModerationNotice = () => {
  const { lastModeration } = useSocketContext();
  return <TimedNotice event={lastModeration} text={lastModeration?.text ?? ""} />;
};

/** Shown to everyone for as long as the meeting is recorded, with how long it has been. */
const RecordingIndicator = () => {
  const { recording } = useSocketContext();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [recording]);
  if (!recording) return null;
  // The server's clock and ours may differ a little; never show a negative time.
  const elapsed = Math.max(0, Math.floor((now - recording.since) / 1000));
  const h = Math.floor(elapsed / 3600);
  const m = Math.floor((elapsed % 3600) / 60);
  const sec = String(elapsed % 60).padStart(2, "0");
  const time = h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
  return (
    <div className={`${classes.notice} ${classes.recording}`} role="status" data-testid="recording-indicator">
      <span className={classes.recordingDot} aria-hidden />
      Recording <span aria-hidden>{time}</span>
      <span className={classes.recordingBy}>· started by {recording.by}</span>
    </div>
  );
};

const HomeLink = () => (
  <Link className={classes.homeLink} href="/">
    <House weight="bold" aria-hidden />
    <span>Back to the start page</span>
  </Link>
);

export default Room;
