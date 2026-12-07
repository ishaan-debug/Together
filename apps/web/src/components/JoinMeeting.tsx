"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { SignIn } from "@phosphor-icons/react";
import { parseRoomInput } from "@together/shared";

import { useAuth } from "@/contexts/AuthContext";
import { findMeeting } from "@/lib/api";
import classes from "@/styles/components/joinMeeting.module.scss";

/** Joins a meeting from a code or a pasted invite link, and says so when it isn't one or doesn't exist. */
const JoinMeeting = () => {
  const router = useRouter();
  const { callApi } = useAuth();
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const join = async (e: FormEvent) => {
    e.preventDefault();
    const roomId = parseRoomInput(input);
    if (!roomId) {
      setError(
        input.trim() ? "That isn't a meeting code. Codes look like abc-defg-hij." : "Enter a meeting code or link.",
      );
      return;
    }
    // Check here, so a mistyped code is explained on this page instead of after the room page opens.
    setBusy(true);
    const result = await findMeeting(callApi, roomId);
    if (!result.ok) {
      setBusy(false);
      setError(
        result.error.error === "meeting-not-found"
          ? "There's no meeting with that code. Check it and try again."
          : result.error.message,
      );
      return;
    }
    router.push(`/room/${roomId}`);
  };

  return (
    <form className={classes.joinMeeting} onSubmit={(e) => void join(e)} noValidate>
      <h2>Join</h2>
      <label htmlFor="meeting-code" className={classes.label}>
        Meeting code or link
      </label>
      <input
        id="meeting-code"
        placeholder="abc-defg-hij"
        type="text"
        value={input}
        onChange={(e) => {
          setInput(e.target.value);
          setError(null);
        }}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? "meeting-code-error" : undefined}
        autoComplete="off"
        spellCheck={false}
      />
      <p id="meeting-code-error" className={classes.error} role="alert">
        {error}
      </p>
      <button type="submit" disabled={busy}>
        <span>{busy ? "Finding the meeting…" : "Join"}</span>
        <SignIn weight="bold" />
      </button>
    </form>
  );
};

export default JoinMeeting;
