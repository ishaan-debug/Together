"use client";

import { useEffect, useRef, useState } from "react";
import {
  DotsThreeVertical,
  Hand,
  LockSimple,
  Microphone,
  MicrophoneSlash,
  MonitorArrowUp,
  VideoCamera,
  VideoCameraSlash,
  X,
} from "@phosphor-icons/react";
import { canAdmit, canModerate, ROLE_NAMES, type Participant, type ParticipantId } from "@together/shared";

import { NetworkIcon } from "./VideoGrid";
import { useSocketContext, type ModerateError } from "@/contexts/SocketContext";
import panel from "@/styles/components/panel.module.scss";
import classes from "@/styles/components/participants.module.scss";

const MODERATION_PROBLEMS: Record<ModerateError, string> = {
  "not-allowed": "You can't do that any more. Your role, or theirs, has changed.",
  "not-found": "They're not here any more.",
  "room-full": "The meeting is full. Someone has to leave before anyone else can join.",
  "server-full": "The service is busy, so nobody else can join right now. Try again in a few minutes.",
  "too-fast": "You're doing that too quickly. Wait a moment, then try again.",
  "not-in-room": "You're not in the meeting right now.",
  invalid: "Something went wrong. Try again.",
  offline: "Can't reach the server. Check your connection, then try again.",
};

/**
 * Everyone in the meeting, with their role, raised hand, microphone, camera and connection, as the
 * server reports them. Raised hands come first, in the order they went up. The host and moderators
 * get a menu of actions on each person they may act on, and see who is asking to join, to let them in
 * or turn them away; the host also gets the meeting's lock and the waiting room switch.
 */
const Participants = ({ onClose }: { onClose: () => void }) => {
  const {
    self,
    peers,
    media,
    locked,
    lockRoom,
    waitingRoom,
    setWaitingRoom,
    waiting,
    admitParticipant,
    denyParticipant,
  } = useSocketContext();
  /** Whose actions menu is open. */
  const [menuFor, setMenuFor] = useState<ParticipantId | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Escape closes the open menu first, then the panel.
      if (menuFor) setMenuFor(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, menuFor]);

  /** Runs a moderation request, showing why if it was not done. */
  const run = async (request: Promise<ModerateError | null>) => {
    setMenuFor(null);
    const error = await request;
    setProblem(error ? MODERATION_PROBLEMS[error] : null);
  };

  // Your own row shows your controls' state at once, without waiting for the server.
  const you: Participant | null = self && { ...self, audio: media.audioEnabled, video: media.videoEnabled };
  const all = you ? [you, ...peers] : peers;
  // Raised hands first, in the order they went up; then everyone else as before (you first).
  const raised = all.filter((p) => p.hand !== null).sort((a, b) => a.hand! - b.hand!);
  const everyone = [...raised, ...all.filter((p) => p.hand === null)];
  const isHost = self?.role === "host";
  const admits = self !== null && canAdmit(self.role);

  return (
    <div id="participants" className={panel.panel} role="dialog" aria-label="People in this meeting">
      <div className={panel.header}>
        <h2>People ({everyone.length})</h2>
        <button className={panel.close} aria-label="Close the list of people" onClick={onClose}>
          <X weight="bold" />
        </button>
      </div>
      {isHost ? (
        <label className={classes.lock}>
          <input
            type="checkbox"
            role="switch"
            checked={locked}
            onChange={(e) => void run(lockRoom(e.target.checked))}
          />
          <span>Lock the meeting</span>
          <span className={classes.note}>{locked ? "Nobody new can join" : "Anyone with the link can join"}</span>
        </label>
      ) : (
        locked && (
          <p className={classes.lockNote}>
            <LockSimple weight="bold" aria-hidden /> The host has locked this meeting
          </p>
        )
      )}
      {isHost && (
        <label className={classes.lock}>
          <input
            type="checkbox"
            role="switch"
            checked={waitingRoom}
            onChange={(e) => void run(setWaitingRoom(e.target.checked))}
          />
          <span>Everyone asks to join</span>
          <span className={classes.note}>
            {waitingRoom ? "Everyone waits until they're let in" : "Only guests wait; signed-in people join directly"}
          </span>
        </label>
      )}
      {problem && (
        <p className={classes.problem} role="alert">
          {problem}
        </p>
      )}
      {admits && waiting.length > 0 && (
        <section className={classes.waiting} aria-label="Asking to join">
          <h3>Asking to join ({waiting.length})</h3>
          <ul className={classes.list}>
            {waiting.map((w) => (
              <li key={w.id} className={classes.person} data-testid="waiting-person">
                <span className={classes.name}>
                  {w.name}
                  {w.guest && <span className={classes.note}> · guest</span>}
                </span>
                <button
                  className={classes.admit}
                  aria-label={`Let ${w.name} in`}
                  onClick={() => void run(admitParticipant(w.id))}
                >
                  Admit
                </button>
                <button
                  className={classes.deny}
                  aria-label={`Don't let ${w.name} in`}
                  onClick={() => void run(denyParticipant(w.id))}
                >
                  Deny
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {waiting.length > 0 && admits && <h3 className={classes.inMeeting}>In the meeting</h3>}
      <ul className={classes.list}>
        {everyone.map((p) => (
          <li key={p.id} className={classes.person} data-testid="participant" data-participant={p.id}>
            <span className={classes.name}>
              {p.name}
              {p === you && <span className={classes.note}> (you)</span>}
              {p.role !== "participant" && (
                <span className={classes.role} data-testid="participant-role">
                  {ROLE_NAMES[p.role]}
                </span>
              )}
              {p.connection === "reconnecting" && <span className={classes.note}> · reconnecting…</span>}
            </span>
            <NetworkIcon quality={p.network} who={p === you ? "You" : p.name} />
            {p.presenting && (
              <span className={classes.on} title="Presenting" data-testid="participant-presenting">
                <MonitorArrowUp weight="bold" aria-hidden />
                <span className={classes.visuallyHidden}>Presenting</span>
              </span>
            )}
            {p.hand !== null && (
              <span className={classes.hand} title="Hand raised" data-testid="participant-hand">
                <Hand weight="fill" aria-hidden />
                <span className={classes.visuallyHidden}>Hand raised</span>
              </span>
            )}
            <span className={p.audio ? classes.on : classes.off} title={p.audio ? "Microphone on" : "Muted"}>
              {p.audio ? <Microphone weight="bold" aria-hidden /> : <MicrophoneSlash weight="bold" aria-hidden />}
              <span className={classes.visuallyHidden}>{p.audio ? "Microphone on" : "Microphone muted"}</span>
            </span>
            <span className={p.video ? classes.on : classes.off} title={p.video ? "Camera on" : "Camera off"}>
              {p.video ? <VideoCamera weight="bold" aria-hidden /> : <VideoCameraSlash weight="bold" aria-hidden />}
              <span className={classes.visuallyHidden}>{p.video ? "Camera on" : "Camera off"}</span>
            </span>
            {self && canModerate(self, p) && (
              <PersonActions
                person={p}
                open={menuFor === p.id}
                onToggle={() => setMenuFor(menuFor === p.id ? null : p.id)}
                run={run}
              />
            )}
          </li>
        ))}
      </ul>
    </div>
  );
};

/** The button that opens the actions menu for one person. */
const PersonActions = ({
  person: p,
  open,
  onToggle,
  run,
}: {
  person: Participant;
  open: boolean;
  onToggle: () => void;
  run: (request: Promise<ModerateError | null>) => Promise<void>;
}) => {
  const menuId = `actions-${p.id}`;
  return (
    <>
      <button
        className={classes.more}
        aria-label={`Actions for ${p.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={onToggle}
      >
        <DotsThreeVertical weight="bold" aria-hidden />
      </button>
      {/* Opens under the row, inside the panel (which scrolls on a small screen). Mounted only while
          open, so it always opens on its first step. */}
      {open && <ActionsMenu id={menuId} person={p} run={run} />}
    </>
  );
};

/** What your role allows you to do to one person. Removing them, or handing them the host role, asks once more. */
const ActionsMenu = ({
  id,
  person: p,
  run,
}: {
  id: string;
  person: Participant;
  run: (request: Promise<ModerateError | null>) => Promise<void>;
}) => {
  const { self, muteParticipant, lowerHand, removeParticipant, setRole, stopShareOf } = useSocketContext();
  const [confirming, setConfirming] = useState<"remove" | "host" | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Focus the first action, so the keyboard carries on from the button that opened the menu, and
  // bring the whole menu into view.
  useEffect(() => {
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    menuRef.current?.scrollIntoView({ block: "nearest" });
  }, [confirming]);

  if (!self) return null;
  const isHost = self.role === "host";
  const may = canModerate(self, p);

  return (
    <div id={id} ref={menuRef} className={classes.menu} role="menu" aria-label={`Actions for ${p.name}`}>
      {confirming ? (
        <>
          <p className={classes.confirm}>
            {confirming === "remove"
              ? `Remove ${p.name} from the meeting?`
              : `Make ${p.name} the host? You'll become a moderator.`}
          </p>
          <button
            role="menuitem"
            className={confirming === "remove" ? classes.danger : undefined}
            onClick={() => void run(confirming === "remove" ? removeParticipant(p.id) : setRole(p.id, "host"))}
          >
            {confirming === "remove" ? "Remove" : "Make host"}
          </button>
          <button role="menuitem" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </>
      ) : (
        <>
          {may && p.audio && (
            <button role="menuitem" onClick={() => void run(muteParticipant(p.id))}>
              Mute
            </button>
          )}
          {may && p.presenting && (
            <button role="menuitem" onClick={() => void run(stopShareOf(p.id))}>
              Stop presenting
            </button>
          )}
          {may && p.hand !== null && (
            <button role="menuitem" onClick={() => void run(lowerHand(p.id))}>
              Lower hand
            </button>
          )}
          {isHost && p.role === "participant" && (
            <button role="menuitem" onClick={() => void run(setRole(p.id, "moderator"))}>
              Make moderator
            </button>
          )}
          {isHost && p.role === "moderator" && (
            <button role="menuitem" onClick={() => void run(setRole(p.id, "participant"))}>
              Remove moderator role
            </button>
          )}
          {isHost && (
            <button role="menuitem" onClick={() => setConfirming("host")}>
              Make host
            </button>
          )}
          {may && (
            <button role="menuitem" className={classes.danger} onClick={() => setConfirming("remove")}>
              Remove from meeting
            </button>
          )}
        </>
      )}
    </div>
  );
};

export default Participants;
