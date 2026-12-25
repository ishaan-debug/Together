"use client";

// Reminders before scheduled meetings (roadmap 3.6), while the app is open in any tab: a notice on
// the page and, if the person allowed it, a browser notification. Email reminders wait for an email
// service. Only meetings the signed-in person scheduled are watched.

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { BellRinging, X } from "@phosphor-icons/react";
import { nextOccurrence, type MeetingInfo, type Schedule } from "@together/shared";

import { useAuth } from "@/contexts/AuthContext";
import { myMeetings } from "@/lib/api";
import { meetingName } from "@/lib/calendar";
import classes from "@/styles/components/meetingReminders.module.scss";

/** How long before a meeting starts its reminder comes. */
export const REMINDER_MINUTES = 5;
/** The list is fetched again this often, so meetings scheduled in another tab or device are seen. */
const REFRESH_MS = 10 * 60 * 1000;
/** Pages that change meetings fire this so the reminders know at once. */
export const MEETINGS_CHANGED = "together:meetings-changed";
/** Reminders already shown, so a refresh or another tab does not show one twice. */
const SHOWN_KEY = "together.remindersShown";

type Reminder = { key: string; code: string; title: string; start: Date };

function alreadyShown(key: string): boolean {
  try {
    const shown = JSON.parse(localStorage.getItem(SHOWN_KEY) ?? "[]") as string[];
    if (shown.includes(key)) return true;
    // Only the last few matter: these are for meetings in the next few minutes.
    localStorage.setItem(SHOWN_KEY, JSON.stringify([...shown.slice(-49), key]));
    return false;
  } catch {
    return false;
  }
}

const timeOf = (d: Date) => new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(d);

export default function MeetingReminders() {
  const { auth, callApi } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const [showing, setShowing] = useState<Reminder[]>([]);
  const [meetings, setMeetings] = useState<MeetingInfo[]>([]);
  const pathRef = useRef(pathname);
  const signedIn = auth.status === "signedIn";

  useEffect(() => {
    pathRef.current = pathname;
  }, [pathname]);

  const load = useCallback(async () => {
    const result = await myMeetings(callApi);
    if (result.ok) setMeetings(result.data.meetings);
  }, [callApi]);

  // The list: when signed in, every REFRESH_MS, and whenever a page here changes a meeting.
  useEffect(() => {
    if (!signedIn) return;
    const first = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), REFRESH_MS);
    const changed = () => void load();
    window.addEventListener(MEETINGS_CHANGED, changed);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      window.removeEventListener(MEETINGS_CHANGED, changed);
    };
  }, [signedIn, load]);

  // A timer for each meeting's next start, REMINDER_MINUTES before it.
  useEffect(() => {
    if (!signedIn) return;
    const timers = meetings.flatMap((meeting) => {
      const next = meeting.schedule && nextOccurrence(meeting.schedule as Schedule);
      if (!next) return [];
      const remindAt = next.start.getTime() - REMINDER_MINUTES * 60_000;
      const wait = remindAt - Date.now();
      // Already started, or too far ahead for this timer (the list is fetched again before then).
      if (next.start.getTime() <= Date.now() || wait > REFRESH_MS * 2) return [];
      return [
        setTimeout(
          () => {
            const reminder: Reminder = {
              key: `${meeting.code}@${next.start.toISOString()}`,
              code: meeting.code,
              title: meetingName(meeting),
              start: next.start,
            };
            // Already in that meeting: no need to be told.
            if (pathRef.current === `/room/${meeting.code}`) return;
            if (alreadyShown(reminder.key)) return;
            setShowing((list) => [...list, reminder]);
            if ("Notification" in window && Notification.permission === "granted") {
              const note = new Notification(reminder.title, {
                body: `Starts at ${timeOf(reminder.start)}. Click to join.`,
                // The same tag in several tabs shows one notification.
                tag: reminder.key,
              });
              note.onclick = () => {
                window.focus();
                router.push(`/room/${reminder.code}`);
                note.close();
              };
            }
          },
          Math.max(0, wait),
        ),
      ];
    });
    return () => timers.forEach(clearTimeout);
  }, [meetings, signedIn, router]);

  const dismiss = (key: string) => setShowing((list) => list.filter((r) => r.key !== key));

  if (!signedIn || showing.length === 0) return null;
  return (
    <div className={classes.reminders} role="status" aria-live="polite">
      {showing.map((r) => (
        <div key={r.key} className={classes.reminder}>
          <BellRinging weight="bold" aria-hidden className={classes.icon} />
          <div className={classes.text}>
            <strong>{r.title}</strong>
            <span>Starts at {timeOf(r.start)}</span>
          </div>
          <Link href={`/room/${r.code}`} className={classes.join} onClick={() => dismiss(r.key)}>
            Join
          </Link>
          <button type="button" className={classes.close} onClick={() => dismiss(r.key)} aria-label="Dismiss">
            <X weight="bold" />
          </button>
        </div>
      ))}
    </div>
  );
}
