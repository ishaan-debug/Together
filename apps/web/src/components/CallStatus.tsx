"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Check, CopySimple } from "@phosphor-icons/react";
import type { LeaveReason, RoomId } from "@together/shared";

import classes from "@/styles/components/room.module.scss";

/** A message in place of video: what is happening, and what you can do about it. */
export const Status = ({ title, children }: { title: string; children?: ReactNode }) => (
  <div className={classes.status} role="status">
    <h2>{title}</h2>
    {children}
  </div>
);

export const departureText = (name: string, reason: LeaveReason) =>
  reason === "left"
    ? `${name} left`
    : reason === "removed"
      ? `${name} was removed from the meeting`
      : `${name} lost their connection`;

/** The meeting's link, with a button that copies it. */
export const InviteLink = ({ roomId }: { roomId: RoomId }) => {
  const [copied, setCopied] = useState(false);
  const link = `${window.location.origin}/room/${roomId}`;

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <>
      <p>Send this link to the people you want to meet:</p>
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
