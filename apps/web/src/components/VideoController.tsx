"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { motion } from "motion/react";
import {
  ChatCircleText,
  GearSix,
  NotePencil,
  Hand,
  Microphone,
  MicrophoneSlash,
  MonitorArrowUp,
  PhoneDisconnect,
  Record,
  Smiley,
  Users,
  VideoCamera,
  VideoCameraSlash,
} from "@phosphor-icons/react";

import Chat from "./Chat";
import DeviceSettings from "./DeviceSettings";
import Notes from "./Notes";
import Participants from "./Participants";
import Reactions from "./Reactions";
import { useSocketContext } from "@/contexts/SocketContext";
import useWindowDimensions from "@/hooks/useWindowDimensions";
import chatClasses from "@/styles/components/chat.module.scss";
import classes from "@/styles/components/videoController.module.scss";

type Panel = "settings" | "people" | "chat" | "notes" | "reactions";

/** How long your connection must stay poor before audio only is suggested. */
const AUDIO_ONLY_HINT_MS = 10_000;

const RECORD_PROBLEMS = {
  offline: "Couldn't reach the server. Check your connection and try again.",
  "not-in-room": "You're not in the meeting any more.",
  "not-allowed": "Only the host can record.",
  unavailable: "Recording isn't available right now.",
  already: "Someone else just changed the recording. Try again.",
  "too-fast": "Wait a moment before trying again.",
} as const;

/** How long a new message shows above the control bar while the chat is closed. */
const PREVIEW_MS = 5000;

/**
 * The call's control bar: microphone, camera, screen, recording (the host), people, chat, notes,
 * reactions and hand, device settings and hang up.
 */
const VideoController = ({ constraintsRef }: { constraintsRef: RefObject<HTMLDivElement | null> }) => {
  const {
    hangUp,
    media,
    peers,
    chat,
    self,
    waiting,
    screen,
    canShareScreen,
    startShare,
    stopShare,
    audioOnly,
    setAudioOnly,
    recording,
    canRecord,
    record,
  } = useSocketContext();
  // A poor connection for a while: suggest audio only, once (until the connection recovers).
  const [suggestAudioOnly, setSuggestAudioOnly] = useState(false);
  const poor = self?.network === "poor" && !audioOnly;
  useEffect(() => {
    if (!poor) return;
    const timer = setTimeout(() => setSuggestAudioOnly(true), AUDIO_ONLY_HINT_MS);
    return () => {
      clearTimeout(timer);
      setSuggestAudioOnly(false);
    };
  }, [poor]);
  // Why the last attempt to share failed, shown above the bar until the next attempt.
  const [shareError, setShareError] = useState<string | null>(null);
  const sharing = screen !== null;
  const toggleShare = () => {
    setShareError(null);
    if (sharing) return stopShare();
    // Someone else may be presenting: starting takes over (they are told).
    void startShare().then(setShareError);
  };
  // Only the host records, and only where the server can.
  const isHost = self?.role === "host";
  const [recordBusy, setRecordBusy] = useState(false);
  const toggleRecording = () => {
    setShareError(null);
    setRecordBusy(true);
    void record(!recording).then((error) => {
      setRecordBusy(false);
      if (error) setShareError(RECORD_PROBLEMS[error]);
    });
  };
  const handUp = self?.hand != null;
  const { width } = useWindowDimensions();
  // One panel at a time: they open in the same place.
  const [panel, setPanel] = useState<Panel | null>(null);
  const settingsOpen = panel === "settings";
  const chatOpen = panel === "chat";
  const { audioEnabled, videoEnabled, setAudioEnabled, setVideoEnabled } = media;
  const count = peers.length + 1;

  // The message being written, kept while the chat is closed.
  const [draft, setDraft] = useState("");
  // Messages seen: what was said before you joined, and everything up to when the chat was last open.
  const [read, setRead] = useState(() => new Set(chat.map((m) => m.id)));
  const chatRef = useRef(chat);
  useEffect(() => {
    chatRef.current = chat;
  }, [chat]);
  const markRead = useCallback(() => setRead(new Set(chatRef.current.map((m) => m.id))), []);
  const unread = chatOpen ? [] : chat.filter((m) => m.from !== self?.id && !read.has(m.id));

  const open = (which: Panel | null) => {
    // Opening or closing the chat marks everything in it as seen.
    if (chatOpen || which === "chat") markRead();
    setPanel(which);
  };
  const toggle = (which: Panel) => open(panel === which ? null : which);
  const close = useCallback(() => setPanel(null), []);
  const closeChat = useCallback(() => {
    markRead();
    setPanel(null);
  }, [markRead]);

  // The newest unread message shows for a few seconds; this is the one that has shown long enough.
  const latest = unread.at(-1) ?? null;
  const [expired, setExpired] = useState<string | null>(null);
  useEffect(() => {
    if (!latest) return;
    const timer = setTimeout(() => setExpired(latest.id), PREVIEW_MS);
    return () => clearTimeout(timer);
  }, [latest]);
  const preview = latest && latest.id !== expired ? latest : null;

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
        {/* Phones and tablets cannot share their screen: the button is left out, keeping the bar short. */}
        {canShareScreen && (
          <button
            className={sharing ? classes.sharing : undefined}
            aria-label={sharing ? "Stop presenting" : "Present your screen"}
            aria-pressed={sharing}
            title={
              sharing
                ? "Stop presenting"
                : peers.some((p) => p.presenting)
                  ? "Present your screen instead"
                  : "Present your screen"
            }
            onClick={toggleShare}
            data-testid="share-button"
          >
            <MonitorArrowUp weight={sharing ? "fill" : "bold"} />
          </button>
        )}
        {isHost && canRecord && (
          <button
            className={recording ? classes.recording : undefined}
            aria-label={recording ? "Stop recording" : "Record"}
            aria-pressed={recording !== null}
            title={recording ? "Stop recording the meeting" : "Record the meeting (everyone is told)"}
            disabled={recordBusy}
            onClick={toggleRecording}
            data-testid="record-button"
          >
            <Record weight={recording ? "fill" : "bold"} />
          </button>
        )}
        <button
          className={classes.people}
          aria-label={waiting.length > 0 ? `People (${count}, ${waiting.length} asking to join)` : `People (${count})`}
          aria-expanded={panel === "people"}
          aria-controls="participants"
          title="See who is in the meeting"
          onClick={() => toggle("people")}
        >
          <Users weight="bold" />
          <span className={classes.count} aria-hidden>
            {count}
          </span>
          {/* Only the host and moderators are told who is waiting, so only they ever see this. */}
          {waiting.length > 0 && (
            <span className={chatClasses.badge} aria-hidden data-testid="waiting-count">
              {waiting.length}
            </span>
          )}
        </button>
        <button
          className={classes.people}
          aria-label={unread.length > 0 ? `Chat (${unread.length} unread)` : "Chat"}
          aria-expanded={chatOpen}
          aria-controls="chat"
          title="Chat with everyone in the meeting"
          onClick={() => toggle("chat")}
        >
          <ChatCircleText weight="bold" />
          {unread.length > 0 && (
            <span className={chatClasses.badge} aria-hidden data-testid="chat-unread">
              {unread.length > 99 ? "99+" : unread.length}
            </span>
          )}
        </button>
        <button
          className={classes.people}
          aria-label="Notes"
          aria-expanded={panel === "notes"}
          aria-controls="notes"
          title="Shared notes for this meeting"
          onClick={() => toggle("notes")}
        >
          <NotePencil weight="bold" />
        </button>
        <button
          className={handUp ? classes.handUp : undefined}
          aria-label={handUp ? "Reactions (your hand is raised)" : "Reactions"}
          aria-expanded={panel === "reactions"}
          aria-controls="reactions"
          title="Send a reaction or raise your hand"
          onClick={() => toggle("reactions")}
        >
          {handUp ? <Hand weight="fill" /> : <Smiley weight="bold" />}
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
      {panel === "reactions" && <Reactions onClose={close} />}
      {chatOpen && <Chat onClose={closeChat} draft={draft} setDraft={setDraft} />}
      {panel === "notes" && <Notes onClose={close} />}
      {/* Always there, so screen readers read out each preview as it appears. Clicking one opens the chat
          (or, for someone asking to join, the list of people, to let them in). */}
      <div role="status">
        {shareError ? (
          <button className={chatClasses.preview} data-testid="share-error" onClick={() => setShareError(null)}>
            {shareError}
          </button>
        ) : suggestAudioOnly ? (
          <button
            className={chatClasses.preview}
            data-testid="audio-only-hint"
            onClick={() => {
              setAudioOnly(true);
              setSuggestAudioOnly(false);
            }}
          >
            <strong>Your connection is poor.</strong> Switch to audio only
          </button>
        ) : waiting.length > 0 && panel !== "people" ? (
          <button className={chatClasses.preview} data-testid="waiting-prompt" onClick={() => open("people")}>
            <strong>
              {waiting.length === 1 ? `${waiting[0].name} is` : `${waiting.length} people are`} asking to join.
            </strong>{" "}
            Review
          </button>
        ) : (
          preview && (
            <button className={chatClasses.preview} data-testid="chat-preview" onClick={() => open("chat")}>
              <strong>{preview.name}:</strong> {preview.text || (preview.file && `shared ${preview.file.name}`)}
            </button>
          )
        )}
      </div>
    </>
  );
};

export default VideoController;
