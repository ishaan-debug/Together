"use client";

// The signed-in person's scheduled meetings (roadmap 3.5): schedule one, see what is coming, change or
// delete it, and put it in a calendar (3.6).

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { ArrowLeft, Bell, CalendarPlus, Copy, DownloadSimple, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import { nextOccurrence, RECURRENCE_NAMES, type MeetingInfo, type Schedule } from "@together/shared";

import { MEETINGS_CHANGED, REMINDER_MINUTES } from "@/components/MeetingReminders";
import ScheduleForm from "@/components/ScheduleForm";
import { useAuth } from "@/contexts/AuthContext";
import { createMeeting, deleteMeeting, myMeetings, updateMeeting } from "@/lib/api";
import { downloadIcs, googleCalendarLink, meetingName, meetingUrl } from "@/lib/calendar";
import classes from "@/styles/pages/meetingsPage.module.scss";

type Scheduled = MeetingInfo & { schedule: Schedule };

const changed = () => window.dispatchEvent(new Event(MEETINGS_CHANGED));

const noChanges = () => () => {};
const permissionNow = (): NotificationPermission | "unsupported" =>
  "Notification" in window ? Notification.permission : "unsupported";

/** "Thu 18 Mar, 10:00 – 10:30", in the viewer's own time zone. */
function when(start: Date, end: Date) {
  const day = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" }).format(start);
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
  return `${day}, ${time.format(start)} – ${time.format(end)}`;
}

function MeetingRow({ meeting, onEdit, onDeleted }: { meeting: Scheduled; onEdit: () => void; onDeleted: () => void }) {
  const { callApi } = useAuth();
  const [note, setNote] = useState<string | null>(null);
  const next = nextOccurrence(meeting.schedule);
  const ownZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(meetingUrl(meeting.code));
      setNote("Link copied");
    } catch {
      setNote(meetingUrl(meeting.code));
    }
  };

  const remove = async () => {
    const what = meeting.schedule.recurrence ? "this meeting and all its repeats" : "this meeting";
    if (!window.confirm(`Delete ${what}? Its link stops working and its history is deleted.`)) return;
    const result = await deleteMeeting(callApi, meeting.code);
    if (result.ok) onDeleted();
    else setNote(result.error.message);
  };

  return (
    <li className={classes.meeting}>
      <div className={classes.meetingInfo}>
        <strong>{meetingName(meeting)}</strong>
        {next && <span>{when(next.start, next.end)}</span>}
        <span className={classes.muted}>
          {meeting.schedule.recurrence ? RECURRENCE_NAMES[meeting.schedule.recurrence] : "Once"}
          {meeting.schedule.timeZone !== ownZone && ` · ${meeting.schedule.timeZone.replace(/_/g, " ")} time`}
          {" · "}
          {meeting.code}
        </span>
        {note && (
          <span className={classes.note} role="status">
            {note}
          </span>
        )}
      </div>
      <div className={classes.actions}>
        <Link href={`/room/${meeting.code}`} className={classes.primaryLink}>
          Join
        </Link>
        <button
          type="button"
          className={classes.icon}
          onClick={() => void copy()}
          title="Copy link"
          aria-label="Copy link"
        >
          <Copy weight="bold" />
        </button>
        <a
          className={classes.icon}
          href={googleCalendarLink(meeting)}
          target="_blank"
          rel="noopener noreferrer"
          title="Add to Google Calendar"
          aria-label="Add to Google Calendar"
        >
          <CalendarPlus weight="bold" />
        </a>
        <button
          type="button"
          className={classes.icon}
          onClick={() => downloadIcs(meeting)}
          title="Download for other calendars (.ics)"
          aria-label="Download for other calendars (.ics)"
        >
          <DownloadSimple weight="bold" />
        </button>
        <button type="button" className={classes.icon} onClick={onEdit} title="Change" aria-label="Change">
          <PencilSimple weight="bold" />
        </button>
        <button type="button" className={classes.icon} onClick={() => void remove()} title="Delete" aria-label="Delete">
          <Trash weight="bold" />
        </button>
      </div>
    </li>
  );
}

export default function MyMeetings() {
  const { auth, callApi } = useAuth();
  const [meetings, setMeetings] = useState<Scheduled[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** "new", the code of the meeting being changed, or null. */
  const [editing, setEditing] = useState<string | null>(null);
  const [asked, setAsked] = useState<NotificationPermission | null>(null);
  const permission = useSyncExternalStore(noChanges, permissionNow, () => "unsupported" as const);
  const notifications = asked ?? permission;
  const signedIn = auth.status === "signedIn";

  const load = useCallback(async () => {
    const result = await myMeetings(callApi);
    if (result.ok) {
      setMeetings(result.data.meetings.filter((m): m is Scheduled => m.schedule !== null));
      setLoadError(null);
    } else setLoadError(result.error.message);
  }, [callApi]);

  useEffect(() => {
    if (!signedIn) return;
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [signedIn, load]);

  const afterChange = () => {
    setEditing(null);
    changed();
    void load();
  };

  const askPermission = async () => setAsked(await Notification.requestPermission());

  if (auth.status === "loading") return <main className={classes.page} />;
  if (auth.status === "signedOut")
    return (
      <main className={classes.page}>
        <div className={classes.card}>
          <Link href="/" className={classes.back}>
            <ArrowLeft aria-hidden /> Back
          </Link>
          <h1>My meetings</h1>
          <p>
            <Link href="/login?next=/meetings">Sign in</Link> to schedule meetings and see your meeting history. You can
            still start a meeting right away without an account.
          </p>
        </div>
      </main>
    );

  const editingMeeting = meetings?.find((m) => m.code === editing) ?? null;

  return (
    <main className={classes.page}>
      <div className={classes.card}>
        <Link href="/" className={classes.back}>
          <ArrowLeft aria-hidden /> Back
        </Link>
        <div className={classes.heading}>
          <h1>My meetings</h1>
          <Link href="/history" className={classes.quietLink}>
            History
          </Link>
        </div>

        {notifications === "default" && (
          <div className={classes.banner}>
            <Bell weight="bold" aria-hidden />
            <span>Get a browser notification {REMINDER_MINUTES} minutes before your meetings.</span>
            <button type="button" className={classes.quiet} onClick={() => void askPermission()}>
              Turn on
            </button>
          </div>
        )}
        {notifications === "denied" && (
          <p className={classes.muted}>
            Browser notifications are blocked for this site; reminders show on the page while it is open.
          </p>
        )}

        {editing === "new" ? (
          <section>
            <h2 className={classes.subheading}>Schedule a meeting</h2>
            <ScheduleForm
              meeting={null}
              submitLabel="Schedule"
              onCancel={() => setEditing(null)}
              onSubmit={async (details) => {
                const result = await createMeeting(callApi, details);
                if (!result.ok) return result.error;
                afterChange();
                return null;
              }}
            />
          </section>
        ) : editingMeeting ? (
          <section>
            <h2 className={classes.subheading}>Change “{meetingName(editingMeeting)}”</h2>
            <ScheduleForm
              key={editingMeeting.code}
              meeting={editingMeeting}
              submitLabel="Save"
              onCancel={() => setEditing(null)}
              onSubmit={async (details) => {
                const result = await updateMeeting(callApi, editingMeeting.code, details);
                if (!result.ok) return result.error;
                afterChange();
                return null;
              }}
            />
          </section>
        ) : (
          <button type="button" className={classes.primary} onClick={() => setEditing("new")}>
            <Plus weight="bold" aria-hidden /> Schedule a meeting
          </button>
        )}

        <h2 className={classes.subheading}>Coming up</h2>
        {loadError && (
          <p className={classes.formError} role="alert">
            {loadError}
          </p>
        )}
        {meetings === null && !loadError && <p className={classes.muted}>Loading…</p>}
        {meetings?.length === 0 && <p className={classes.muted}>Nothing scheduled.</p>}
        <ul className={classes.list}>
          {meetings?.map((m) => (
            <MeetingRow key={m.code} meeting={m} onEdit={() => setEditing(m.code)} onDeleted={afterChange} />
          ))}
        </ul>
      </div>
    </main>
  );
}
