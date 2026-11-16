"use client";

import { useRouter } from "next/navigation";
import { VideoCamera } from "@phosphor-icons/react";
import { generateRoomId } from "@together/shared";

import classes from "@/styles/components/newMeeting.module.scss";

/** Starts a meeting with a fresh code; the room page then shows the link to send. */
const NewMeeting = () => {
  const router = useRouter();

  return (
    <div className={classes.newMeeting}>
      <h2>Start</h2>
      <p>Start a meeting, then send its link to the person you want to talk to.</p>
      <button className="btn-white" onClick={() => router.push(`/room/${generateRoomId()}`)}>
        <span>New meeting</span>
        <VideoCamera weight="bold" />
      </button>
    </div>
  );
};

export default NewMeeting;
