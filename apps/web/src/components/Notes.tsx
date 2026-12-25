"use client";

// The meeting's shared notes (roadmap 3.7): one plain-text pad everyone in the meeting can edit. Changes
// by others appear as they are made, and your cursor stays where it was.

import { useEffect, useLayoutEffect, useRef } from "react";
import { X } from "@phosphor-icons/react";
import { NOTES_MAX_LENGTH } from "@together/shared";

import { useSocketContext } from "@/contexts/SocketContext";
import type { NotesStatus } from "@/hooks/useMeetingNotes";
import panel from "@/styles/components/panel.module.scss";
import classes from "@/styles/components/notes.module.scss";

const STATUS: Record<NotesStatus, string> = {
  saved: "Saved",
  saving: "Saving…",
  offline: "Not saved: reconnecting…",
  "too-long": `Too long to save: notes can be up to ${NOTES_MAX_LENGTH.toLocaleString()} characters.`,
};

/** Where a caret at `at` in `before` belongs in `after`, given that one stretch of text changed. */
function moveCaret(before: string, after: string, at: number): number {
  let start = 0;
  const shortest = Math.min(before.length, after.length);
  while (start < shortest && before[start] === after[start]) start++;
  // The change starts after the caret: it stays.
  if (at <= start) return at;
  let end = 0;
  while (end < shortest - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  // The caret was after the change: it moves with the text after it. Inside it: to its end.
  return at >= before.length - end ? at + (after.length - before.length) : after.length - end;
}

const Notes = ({ onClose }: { onClose: () => void }) => {
  const { notes } = useSocketContext();
  const { notes: text, setNotes, status, lastEditor } = notes;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  /** The text the box showed last, and whether the change since came from typing here. */
  const shown = useRef(text);
  const typed = useRef(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => inputRef.current?.focus(), []);

  // Someone else changed the notes: keep this person's cursor and selection where they were.
  useLayoutEffect(() => {
    const box = inputRef.current;
    const before = shown.current;
    shown.current = text;
    if (typed.current) {
      typed.current = false;
      return;
    }
    if (!box || before === text || document.activeElement !== box) return;
    const { selectionStart, selectionEnd } = box;
    box.setSelectionRange(moveCaret(before, text, selectionStart), moveCaret(before, text, selectionEnd));
  }, [text]);

  return (
    <div id="notes" className={`${panel.panel} ${classes.notes}`} role="dialog" aria-label="Meeting notes">
      <div className={panel.header}>
        <h2>Notes</h2>
        <button className={panel.close} aria-label="Close the notes" onClick={onClose}>
          <X weight="bold" />
        </button>
      </div>
      <p className={classes.note}>
        Everyone in the meeting can read and edit these notes. Signed-in attendees can see them in their meeting history
        afterwards.
      </p>
      <label className={classes.visuallyHidden} htmlFor="notes-input">
        Meeting notes
      </label>
      <textarea
        id="notes-input"
        ref={inputRef}
        className={classes.input}
        value={text}
        placeholder="Agenda, decisions, action items…"
        spellCheck
        onChange={(e) => {
          typed.current = true;
          setNotes(e.target.value);
        }}
        data-testid="notes-input"
      />
      <p className={classes.status} aria-live="polite" data-testid="notes-status">
        {STATUS[status]}
        {lastEditor && status === "saved" && <span> · last edited by {lastEditor}</span>}
      </p>
    </div>
  );
};

export default Notes;
