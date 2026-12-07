"use client";

import { useCallback, useState, type RefObject } from "react";
import { motion } from "motion/react";
import {
  GearSix,
  Microphone,
  MicrophoneSlash,
  PhoneDisconnect,
  Users,
  VideoCamera,
  VideoCameraSlash,
} from "@phosphor-icons/react";

import DeviceSettings from "./DeviceSettings";
import Participants from "./Participants";
import { useSocketContext } from "@/contexts/SocketContext";
import useWindowDimensions from "@/hooks/useWindowDimensions";
import classes from "@/styles/components/videoController.module.scss";

/** The call's control bar: microphone, camera, people, device settings and hang up. */
const VideoController = ({ constraintsRef }: { constraintsRef: RefObject<HTMLDivElement | null> }) => {
  const { hangUp, media, peers } = useSocketContext();
  const { width } = useWindowDimensions();
  // One panel at a time: they open in the same place.
  const [panel, setPanel] = useState<"settings" | "people" | null>(null);
  const toggle = (which: "settings" | "people") => setPanel((open) => (open === which ? null : which));
  const close = useCallback(() => setPanel(null), []);
  const settingsOpen = panel === "settings";
  const { audioEnabled, videoEnabled, setAudioEnabled, setVideoEnabled } = media;
  const count = peers.length + 1;

  return (
    <>
      <motion.div
        className={classes.controller}
        animate={width >= 1200 ? { y: -10 } : { x: 10, y: -10 }}
        drag={true}
        dragConstraints={constraintsRef}
      >
        <button
          className={audioEnabled ? undefined : classes.off}
          aria-label="Mute"
          aria-pressed={!audioEnabled}
          title={audioEnabled ? "Mute your microphone" : "Unmute your microphone"}
          onClick={() => setAudioEnabled(!audioEnabled)}
        >
          {audioEnabled ? <Microphone weight="bold" /> : <MicrophoneSlash weight="bold" />}
        </button>
        <button
          className={videoEnabled ? undefined : classes.off}
          aria-label="Turn camera off"
          aria-pressed={!videoEnabled}
          title={videoEnabled ? "Turn your camera off" : "Turn your camera on"}
          onClick={() => setVideoEnabled(!videoEnabled)}
        >
          {videoEnabled ? <VideoCamera weight="bold" /> : <VideoCameraSlash weight="bold" />}
        </button>
        <button
          className={classes.people}
          aria-label={`People (${count})`}
          aria-expanded={panel === "people"}
          aria-controls="participants"
          title="See who is in the meeting"
          onClick={() => toggle("people")}
        >
          <Users weight="bold" />
          <span className={classes.count} aria-hidden>
            {count}
          </span>
        </button>
        <button
          aria-label="Device settings"
          aria-expanded={settingsOpen}
          aria-controls="device-settings"
          title="Choose camera, microphone and speaker"
          onClick={() => toggle("settings")}
        >
          <GearSix weight="bold" />
        </button>
        <button className={classes.hangUp} aria-label="Leave call" title="Leave the call" onClick={hangUp}>
          <PhoneDisconnect weight="bold" />
        </button>
      </motion.div>
      {settingsOpen && <DeviceSettings onClose={close} />}
      {panel === "people" && <Participants onClose={close} />}
    </>
  );
};

export default VideoController;
