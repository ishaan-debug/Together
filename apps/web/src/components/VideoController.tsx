"use client";

import { useState, type RefObject } from "react";
import { motion } from "motion/react";
import {
  GearSix,
  Microphone,
  MicrophoneSlash,
  PhoneDisconnect,
  VideoCamera,
  VideoCameraSlash,
} from "@phosphor-icons/react";

import DeviceSettings from "./DeviceSettings";
import { useSocketContext } from "@/contexts/SocketContext";
import useWindowDimensions from "@/hooks/useWindowDimensions";
import classes from "@/styles/components/videoController.module.scss";

/** The call's control bar: microphone, camera, device settings and hang up. */
const VideoController = ({ constraintsRef }: { constraintsRef: RefObject<HTMLDivElement | null> }) => {
  const { hangUp, media } = useSocketContext();
  const { width } = useWindowDimensions();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { audioEnabled, videoEnabled, setAudioEnabled, setVideoEnabled } = media;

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
          aria-label="Device settings"
          aria-expanded={settingsOpen}
          aria-controls="device-settings"
          title="Choose camera, microphone and speaker"
          onClick={() => setSettingsOpen((open) => !open)}
        >
          <GearSix weight="bold" />
        </button>
        <button className={classes.hangUp} aria-label="Leave call" title="Leave the call" onClick={hangUp}>
          <PhoneDisconnect weight="bold" />
        </button>
      </motion.div>
      {settingsOpen && <DeviceSettings onClose={() => setSettingsOpen(false)} />}
    </>
  );
};

export default VideoController;
