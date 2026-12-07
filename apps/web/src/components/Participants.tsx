"use client";

import { useEffect } from "react";
import { Microphone, MicrophoneSlash, VideoCamera, VideoCameraSlash, X } from "@phosphor-icons/react";
import type { Participant } from "@together/shared";

import { useSocketContext } from "@/contexts/SocketContext";
import panel from "@/styles/components/panel.module.scss";
import classes from "@/styles/components/participants.module.scss";

/** Everyone in the meeting, with their microphone, camera and connection, as the server reports them. */
const Participants = ({ onClose }: { onClose: () => void }) => {
  const { self, peers, media } = useSocketContext();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Your own row shows your controls' state at once, without waiting for the server.
  const you: Participant | null = self && { ...self, audio: media.audioEnabled, video: media.videoEnabled };
  const everyone = you ? [you, ...peers] : peers;

  return (
    <div id="participants" className={panel.panel} role="dialog" aria-label="People in this meeting">
      <div className={panel.header}>
        <h2>People ({everyone.length})</h2>
        <button className={panel.close} aria-label="Close the list of people" onClick={onClose}>
          <X weight="bold" />
        </button>
      </div>
      <ul className={classes.list}>
        {everyone.map((p) => (
          <li key={p.id} className={classes.person} data-testid="participant">
            <span className={classes.name}>
              {p.name}
              {p === you && <span className={classes.note}> (you)</span>}
              {p.connection === "reconnecting" && <span className={classes.note}> · reconnecting…</span>}
            </span>
            <span className={p.audio ? classes.on : classes.off} title={p.audio ? "Microphone on" : "Muted"}>
              {p.audio ? <Microphone weight="bold" aria-hidden /> : <MicrophoneSlash weight="bold" aria-hidden />}
              <span className={classes.visuallyHidden}>{p.audio ? "Microphone on" : "Microphone muted"}</span>
            </span>
            <span className={p.video ? classes.on : classes.off} title={p.video ? "Camera on" : "Camera off"}>
              {p.video ? <VideoCamera weight="bold" aria-hidden /> : <VideoCameraSlash weight="bold" aria-hidden />}
              <span className={classes.visuallyHidden}>{p.video ? "Camera on" : "Camera off"}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
};

export default Participants;
