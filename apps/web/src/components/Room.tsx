"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { motion } from "motion/react";
import { ArrowClockwise, Check, CopySimple, House } from "@phosphor-icons/react";
import type { RoomId } from "@together/shared";

import CallNotice from "./CallNotice";
import MediaNotice from "./MediaNotice";
import VideoController from "./VideoController";
import { useSocketContext } from "@/contexts/SocketContext";
import classes from "@/styles/components/room.module.scss";
import grid from "@/styles/layout/grid.module.scss";

/** The meeting page: joins the room once the camera is on and shows the call, or why there is none yet. */
const Room = ({ roomId }: { roomId: RoomId }) => {
  const { media, joinRoom, leaveRoom } = useSocketContext();
  const cameraReady = media.status === "ready";

  // Join once the camera is on; leave when this page closes. Both are safe to repeat.
  useEffect(() => {
    if (!cameraReady) return;
    joinRoom(roomId);
    return leaveRoom;
  }, [roomId, cameraReady, joinRoom, leaveRoom]);

  return (
    <div className={grid.gridContainer}>
      <Call roomId={roomId} />
    </div>
  );
};

const Call = ({ roomId }: { roomId: RoomId }) => {
  const constraintsRef = useRef<HTMLDivElement>(null);
  const { media, stream, room, remote, remoteStream, callError, joinRoom } = useSocketContext();
  const joined = room.status === "joined";

  // Streams can arrive before this page renders its <video> elements; attach each once both exist.
  const showRemote = useCallback(
    (video: HTMLVideoElement | null) => {
      if (video && remoteStream) video.srcObject = remoteStream;
    },
    [remoteStream],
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
  else if (room.status === "error" && room.error === "room-full")
    status = (
      <Status title="This meeting is full">
        <p>Calls are one-to-one for now, and two people are already here.</p>
        {tryAgain}
        <HomeLink />
      </Status>
    );
  else if (room.status === "error")
    status = (
      <Status title="Can't reach the server">
        <p>Check your connection, then try again.</p>
        {tryAgain}
      </Status>
    );
  else if (!joined) status = <Status title="Joining…" />;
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
      <motion.div className={classes.userVideo} ref={constraintsRef}>
        {remoteStream && !callError ? <video playsInline ref={showRemote} autoPlay /> : status}
      </motion.div>
      <motion.div className={classes.myVideo} animate={{ x: -10, y: -10 }} drag={true} dragConstraints={constraintsRef}>
        {stream && <video playsInline muted ref={showSelf} autoPlay />}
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
