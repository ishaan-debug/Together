"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { VideoCamera } from "@phosphor-icons/react";

import { useAuth } from "@/contexts/AuthContext";
import { createMeeting } from "@/lib/api";
import classes from "@/styles/components/newMeeting.module.scss";

/** Starts a meeting (the server picks its code and saves it); the room page then shows the link to send. */
const NewMeeting = () => {
  const router = useRouter();
  const { callApi } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    setBusy(true);
    setError(null);
    const result = await createMeeting(callApi);
    if (!result.ok) {
      setBusy(false);
      setError(result.error.message);
      return;
    }
    // Stays busy until the room page replaces this one.
    router.push(`/room/${result.data.meeting.code}`);
  };

  return (
    <div className={classes.newMeeting}>
      <h2>Start</h2>
      <p>Start a meeting, then send its link to the person you want to talk to.</p>
      <button className="btn-white" onClick={() => void start()} disabled={busy}>
        <span>{busy ? "Starting…" : "New meeting"}</span>
        <VideoCamera weight="bold" />
      </button>
      <Link href="/meetings" className={classes.later}>
        Schedule for later
      </Link>
      <p className={classes.error} role="alert">
        {error}
      </p>
    </div>
  );
};

export default NewMeeting;
