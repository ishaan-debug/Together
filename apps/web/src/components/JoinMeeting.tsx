"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { SignIn } from "@phosphor-icons/react";
import { parseRoomInput } from "@together/shared";

import classes from "@/styles/components/joinMeeting.module.scss";

/** Joins a meeting from a code or a pasted invite link, and says so when neither is valid. */
const JoinMeeting = () => {
  const router = useRouter();
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const join = (e: FormEvent) => {
    e.preventDefault();
    const roomId = parseRoomInput(input);
    if (!roomId) {
      setError(
        input.trim() ? "That isn't a meeting code. Codes look like abc-defg-hij." : "Enter a meeting code or link.",
      );
      return;
    }
    router.push(`/room/${roomId}`);
  };

  return (
    <form className={classes.joinMeeting} onSubmit={join} noValidate>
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
      <button type="submit">
        <span>Join</span>
        <SignIn weight="bold" />
      </button>
    </form>
  );
};

export default JoinMeeting;
