"use client";

// Schedules a meeting, or changes one (roadmap 3.5). The date and time are in the chosen time zone,
// which starts as the browser's.

import { useMemo, useState, type FormEvent } from "react";
import {
  fromWallTime,
  RECURRENCE_NAMES,
  RECURRENCES,
  TITLE_MAX_LENGTH,
  wallTime,
  type ApiError,
  type MeetingInfo,
  type Recurrence,
  type Schedule,
} from "@together/shared";

import classes from "@/styles/pages/meetingsPage.module.scss";

const DURATIONS = [15, 30, 45, 60, 90, 120, 180, 240];

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

const pad = (n: number) => String(n).padStart(2, "0");

/** The form's starting values: the meeting being changed, or the next half hour from now. */
function initial(meeting: MeetingInfo | null) {
  const timeZone = meeting?.schedule?.timeZone ?? browserZone();
  const start = meeting?.schedule
    ? new Date(meeting.schedule.startsAt)
    : new Date(Math.ceil((Date.now() + 5 * 60_000) / 1_800_000) * 1_800_000);
  const w = wallTime(start, timeZone);
  const until = meeting?.schedule?.repeatUntil ? wallTime(new Date(meeting.schedule.repeatUntil), timeZone) : null;
  return {
    title: meeting?.title ?? "",
    date: `${w.year}-${pad(w.month)}-${pad(w.day)}`,
    time: `${pad(w.hour)}:${pad(w.minute)}`,
    duration: meeting?.schedule?.durationMinutes ?? 30,
    timeZone,
    recurrence: (meeting?.schedule?.recurrence ?? "") as Recurrence | "",
    until: until ? `${until.year}-${pad(until.month)}-${pad(until.day)}` : "",
  };
}

const parseDate = (value: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return m ? { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) } : null;
};

type Props = {
  /** The meeting to change; null to schedule a new one. */
  meeting: MeetingInfo | null;
  submitLabel: string;
  onSubmit: (details: { title: string | null; schedule: Schedule }) => Promise<ApiError | null>;
  onCancel?: () => void;
};

export default function ScheduleForm({ meeting, submitLabel, onSubmit, onCancel }: Props) {
  const [values, setValues] = useState(() => initial(meeting));
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const zones = useMemo(() => {
    const all = Intl.supportedValuesOf("timeZone");
    return all.includes(values.timeZone) ? all : [values.timeZone, ...all];
  }, [values.timeZone]);

  const set = <K extends keyof typeof values>(key: K, value: (typeof values)[K]) =>
    setValues((v) => ({ ...v, [key]: value }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const day = parseDate(values.date);
    const time = /^(\d{2}):(\d{2})$/.exec(values.time);
    if (!day || !time) {
      setError({
        error: "invalid-input",
        message: "Choose a date and time.",
        fields: { startsAt: "Choose a date and time." },
      });
      return;
    }
    const startsAt = fromWallTime({ ...day, hour: Number(time[1]), minute: Number(time[2]) }, values.timeZone);
    const untilDay = values.recurrence && values.until ? parseDate(values.until) : null;
    // The repeats end after the last occurrence that starts on that day.
    const repeatUntil = untilDay ? fromWallTime({ ...untilDay, hour: 23, minute: 59 }, values.timeZone) : null;
    setBusy(true);
    setError(null);
    const problem = await onSubmit({
      title: values.title.trim() || null,
      schedule: {
        startsAt: startsAt.toISOString(),
        durationMinutes: values.duration,
        timeZone: values.timeZone,
        recurrence: values.recurrence || null,
        repeatUntil: repeatUntil?.toISOString() ?? null,
      },
    });
    setBusy(false);
    setError(problem);
  };

  const fieldError = (field: keyof Schedule | "title") =>
    error?.fields?.[field] ? (
      <p className={classes.fieldError} id={`schedule-${field}-error`}>
        {error.fields[field]}
      </p>
    ) : null;

  return (
    <form className={classes.form} onSubmit={(e) => void submit(e)} noValidate>
      <div className={classes.field}>
        <label htmlFor="schedule-title">Title</label>
        <input
          id="schedule-title"
          value={values.title}
          maxLength={TITLE_MAX_LENGTH}
          placeholder="Team sync"
          onChange={(e) => set("title", e.target.value)}
        />
        {fieldError("title")}
      </div>
      <div className={classes.row}>
        <div className={classes.field}>
          <label htmlFor="schedule-date">Date</label>
          <input
            id="schedule-date"
            type="date"
            value={values.date}
            onChange={(e) => set("date", e.target.value)}
            required
          />
        </div>
        <div className={classes.field}>
          <label htmlFor="schedule-time">Time</label>
          <input
            id="schedule-time"
            type="time"
            value={values.time}
            onChange={(e) => set("time", e.target.value)}
            required
          />
        </div>
        <div className={classes.field}>
          <label htmlFor="schedule-duration">Length</label>
          <select
            id="schedule-duration"
            value={values.duration}
            onChange={(e) => set("duration", Number(e.target.value))}
          >
            {[...new Set([...DURATIONS, values.duration])]
              .sort((a, b) => a - b)
              .map((d) => (
                <option key={d} value={d}>
                  {d < 60 ? `${d} min` : `${d / 60} h`.replace(".5 h", "½ h")}
                </option>
              ))}
          </select>
        </div>
      </div>
      {fieldError("startsAt")}
      {fieldError("durationMinutes")}
      <div className={classes.field}>
        <label htmlFor="schedule-zone">Time zone</label>
        <select id="schedule-zone" value={values.timeZone} onChange={(e) => set("timeZone", e.target.value)}>
          {zones.map((z) => (
            <option key={z} value={z}>
              {z.replace(/_/g, " ")}
            </option>
          ))}
        </select>
        {fieldError("timeZone")}
      </div>
      <div className={classes.row}>
        <div className={classes.field}>
          <label htmlFor="schedule-repeat">Repeats</label>
          <select
            id="schedule-repeat"
            value={values.recurrence}
            onChange={(e) => set("recurrence", e.target.value as Recurrence | "")}
          >
            <option value="">Does not repeat</option>
            {RECURRENCES.map((r) => (
              <option key={r} value={r}>
                {RECURRENCE_NAMES[r]}
              </option>
            ))}
          </select>
        </div>
        {values.recurrence && (
          <div className={classes.field}>
            <label htmlFor="schedule-until">Until (optional)</label>
            <input
              id="schedule-until"
              type="date"
              value={values.until}
              onChange={(e) => set("until", e.target.value)}
            />
          </div>
        )}
      </div>
      {fieldError("recurrence")}
      {fieldError("repeatUntil")}
      <p className={classes.formError} role="alert">
        {error && !error.fields ? error.message : null}
      </p>
      <div className={classes.formActions}>
        {onCancel && (
          <button type="button" className={classes.quiet} onClick={onCancel}>
            Cancel
          </button>
        )}
        <button type="submit" className={classes.primary} disabled={busy}>
          {busy ? "Saving…" : submitLabel}
        </button>
      </div>
    </form>
  );
}
