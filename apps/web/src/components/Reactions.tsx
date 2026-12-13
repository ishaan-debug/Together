"use client";

import { useEffect, useState } from "react";
import { Hand, X } from "@phosphor-icons/react";
import { REACTION_NAMES, REACTIONS, type Reaction } from "@together/shared";

import { useSocketContext, type SendReactionError } from "@/contexts/SocketContext";
import panel from "@/styles/components/panel.module.scss";
import classes from "@/styles/components/reactions.module.scss";

const PROBLEMS: Record<SendReactionError, string> = {
  "too-fast": "That's a lot of reactions. Wait a moment, then try again.",
  invalid: "That reaction can't be sent.",
  "not-in-room": "Couldn't send while reconnecting. Try again in a moment.",
  offline: "Couldn't send. Check your connection, then try again.",
};

/**
 * Reactions everyone sees for a moment on your tile, and raising your hand. It stays open after a
 * reaction, so several can be sent in a row.
 */
const Reactions = ({ onClose }: { onClose: () => void }) => {
  const { self, react, raiseHand, serverOnline } = useSocketContext();
  const [problem, setProblem] = useState<string | null>(null);
  const raised = self?.hand != null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const send = async (emoji: Reaction) => {
    setProblem(null);
    const error = await react(emoji);
    if (error) setProblem(PROBLEMS[error]);
  };

  return (
    <div id="reactions" className={`${panel.panel} ${classes.reactions}`} role="dialog" aria-label="Reactions">
      <div className={panel.header}>
        <h2>Reactions</h2>
        <button className={panel.close} aria-label="Close reactions" onClick={onClose}>
          <X weight="bold" />
        </button>
      </div>
      <div className={classes.choices}>
        {REACTIONS.map((emoji) => (
          <button
            key={emoji}
            className={classes.emoji}
            aria-label={`Send ${REACTION_NAMES[emoji]}`}
            title={REACTION_NAMES[emoji]}
            disabled={!serverOnline}
            onClick={() => void send(emoji)}
          >
            {emoji}
          </button>
        ))}
      </div>
      <button
        className={`${classes.hand} ${raised ? classes.raised : ""}`}
        disabled={!serverOnline}
        onClick={() => raiseHand(!raised)}
      >
        <Hand weight={raised ? "fill" : "bold"} aria-hidden />
        <span>{raised ? "Lower hand" : "Raise hand"}</span>
      </button>
      {problem && (
        <p className={classes.problem} role="alert">
          {problem}
        </p>
      )}
    </div>
  );
};

export default Reactions;
