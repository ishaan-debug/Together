"use client";

// The meeting's shared notes (roadmap 3.7), kept in step with the server.
//
// What is typed here shows at once and goes to the server shortly after typing pauses, as the whole
// text with the version it was written on. Changes by others arrive as notesUpdated. When both happen
// at once, the server refuses the stale one ("conflict") and this page merges its typing into the
// latest notes (rebaseEdit) and sends again, so nobody's typing is lost or overwritten.
//
// Invariant: `local` is always `confirmed.text` plus whatever was typed here and not yet accepted.

import { useEffect, useState, type RefObject } from "react";
import {
  rebaseEdit,
  type ClientToServerEvents,
  type Notes,
  type RoomId,
  type ServerToClientEvents,
} from "@together/shared";
import type { Socket } from "socket.io-client";

type SignalingSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

/** Typing pauses this long before the notes are sent. */
const SEND_AFTER_MS = 400;
const REPLY_TIMEOUT_MS = 10_000;

export type NotesStatus = "saved" | "saving" | "offline" | "too-long";

export type MeetingNotes = {
  /** The notes as shown here, your unsent typing included. */
  notes: string;
  setNotes: (text: string) => void;
  status: NotesStatus;
  /** Who last changed the notes (not you), for "last edited by …". */
  lastEditor: string | null;
};

type View = { notes: string; status: NotesStatus; lastEditor: string | null };

/** The syncing itself, one per page; it tells React what to show through `render`. */
class NotesSync {
  private confirmed: Notes = { text: "", version: 0 };
  private local = "";
  private inFlight = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private view: View = { notes: "", status: "saved", lastEditor: null };

  constructor(
    private readonly getSocket: () => SignalingSocket,
    private readonly roomRef: RefObject<RoomId | null>,
    private readonly render: (view: View) => void,
  ) {}

  private update(change: Partial<View>) {
    this.view = { ...this.view, ...change };
    this.render(this.view);
  }

  private show(text: string) {
    this.local = text;
    this.update({ notes: text });
  }

  private later(ms = SEND_AFTER_MS) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.send(), ms);
  }

  private send() {
    clearTimeout(this.timer);
    const roomId = this.roomRef.current;
    if (this.inFlight) return;
    if (!roomId || this.local === this.confirmed.text) {
      if (this.local === this.confirmed.text) this.update({ status: "saved" });
      return;
    }
    const s = this.getSocket();
    if (!s.connected) return this.update({ status: "offline" });
    this.inFlight = true;
    this.update({ status: "saving" });
    const sent = this.local;
    s.timeout(REPLY_TIMEOUT_MS).emit("editNotes", { text: sent, base: this.confirmed.version }, (err, reply) => {
      this.inFlight = false;
      if (this.roomRef.current !== roomId) return;
      if (err) return this.update({ status: "offline" });
      if (reply.ok) {
        if (reply.version > this.confirmed.version) this.confirmed = { text: sent, version: reply.version };
      } else if (reply.error === "conflict") {
        // Someone else's change got there first: put our typing on top of it and try again. (If their
        // change already arrived as notesUpdated, our text is already on top of it.)
        if (reply.notes.version > this.confirmed.version) {
          this.show(rebaseEdit(this.confirmed.text, this.local, reply.notes.text));
          this.confirmed = reply.notes;
        }
      } else if (reply.error === "too-long") {
        return this.update({ status: "too-long" });
      } else if (reply.error === "too-fast") {
        return this.later(2000);
      } else {
        return this.update({ status: "offline" });
      }
      // More was typed meanwhile, or a merge needs sending.
      if (this.local !== this.confirmed.text) this.send();
      else this.update({ status: "saved" });
    });
  }

  /** Typing here. */
  readonly setNotes = (text: string) => {
    this.show(text);
    this.update({ status: text === this.confirmed.text ? "saved" : "saving" });
    this.later();
  };

  /** Joined (or rejoined) a room: start from its notes, keeping typing that wasn't sent yet. */
  readonly joined = (latest: Notes, sameRoom: boolean) => {
    const unsent = sameRoom && this.local !== this.confirmed.text;
    const merged = unsent ? rebaseEdit(this.confirmed.text, this.local, latest.text) : latest.text;
    this.confirmed = latest;
    this.inFlight = false;
    this.show(merged);
    if (unsent) this.send();
    else this.update({ status: "saved" });
  };

  /** Left the room: nothing to keep. */
  readonly cleared = () => {
    clearTimeout(this.timer);
    this.confirmed = { text: "", version: 0 };
    this.inFlight = false;
    this.local = "";
    this.update({ notes: "", status: "saved", lastEditor: null });
  };

  /** Someone else changed the notes. */
  readonly remoteChange = (update: Notes & { by: string }) => {
    if (!this.roomRef.current || update.version <= this.confirmed.version) return;
    // Our typing not yet accepted goes on top of their change; with none, theirs is simply shown.
    const merged = rebaseEdit(this.confirmed.text, this.local, update.text);
    this.confirmed = { text: update.text, version: update.version };
    this.show(merged);
    this.update({ lastEditor: update.by });
  };

  /** Back online: send what was typed meanwhile. */
  readonly reconnected = () => {
    if (this.local !== this.confirmed.text) this.later();
  };

  readonly stop = () => clearTimeout(this.timer);
}

export function useMeetingNotes(
  getSocket: () => SignalingSocket,
  socketVersion: number,
  roomRef: RefObject<RoomId | null>,
) {
  const [view, setView] = useState<View>({ notes: "", status: "saved", lastEditor: null });
  const [sync] = useState(() => new NotesSync(getSocket, roomRef, setView));

  useEffect(() => {
    const s = getSocket();
    s.on("notesUpdated", sync.remoteChange);
    s.on("connect", sync.reconnected);
    return () => {
      s.off("notesUpdated", sync.remoteChange);
      s.off("connect", sync.reconnected);
    };
    // socketVersion: listen on the new connection after moving servers.
  }, [getSocket, socketVersion, sync]);

  useEffect(() => sync.stop, [sync]);

  return { ...view, setNotes: sync.setNotes, joined: sync.joined, cleared: sync.cleared };
}
