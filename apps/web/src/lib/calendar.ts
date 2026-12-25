// Putting a scheduled meeting in someone's calendar (roadmap 3.6): an .ics file, which every calendar
// app opens, and a link that opens Google Calendar's "new event" page already filled in.
//
// Times are written as local times in the meeting's time zone (TZID / ctz), with the repeat rule, so
// the calendar keeps a weekly 10:00 meeting at 10:00 across daylight-saving changes, as the server does.

import { wallTime, type MeetingInfo, type Recurrence, type Schedule, type Wall } from "@together/shared";

/** The link that opens the meeting. */
export const meetingUrl = (code: string) => `${window.location.origin}/room/${code}`;

export const meetingName = (m: Pick<MeetingInfo, "title">) => m.title ?? "Together meeting";

const RULES: Record<Recurrence, string> = {
  daily: "FREQ=DAILY",
  weekdays: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
  weekly: "FREQ=WEEKLY",
  // A month without the day (the 31st) is skipped, as RFC 5545 and the server both do.
  monthly: "FREQ=MONTHLY",
};

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** 20270318T100000: a local date and time, as iCalendar and Google Calendar write it. */
const local = (w: Omit<Wall, "weekday">) =>
  `${pad(w.year, 4)}${pad(w.month)}${pad(w.day)}T${pad(w.hour)}${pad(w.minute)}00`;

/** 20270318T090000Z: a moment in UTC. */
const utc = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");

/** The repeat rule, e.g. FREQ=WEEKLY;UNTIL=20270601T225900Z; null for a one-off meeting. */
function rule(schedule: Schedule): string | null {
  if (!schedule.recurrence) return null;
  const until = schedule.repeatUntil ? `;UNTIL=${utc(new Date(schedule.repeatUntil))}` : "";
  return RULES[schedule.recurrence] + until;
}

function startAndEnd(schedule: Schedule) {
  const start = new Date(schedule.startsAt);
  const end = new Date(start.getTime() + schedule.durationMinutes * 60_000);
  return { start: wallTime(start, schedule.timeZone), end: wallTime(end, schedule.timeZone) };
}

/** Escapes text for an iCalendar value (RFC 5545, 3.3.11). */
const text = (value: string) =>
  value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/** Folds a content line at 75 octets, as RFC 5545 requires (3.1); never inside a character. */
function fold(line: string): string {
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const char of line) {
    const bytes = encoder.encode(char).length;
    // Continuation lines start with a space, which counts towards their 75.
    if (size + bytes > (parts.length === 0 ? 75 : 74)) {
      parts.push(current);
      current = "";
      size = 0;
    }
    current += char;
    size += bytes;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

/** An iCalendar file with the meeting (and its repeats), and a reminder 10 minutes before. */
export function icsFor(meeting: MeetingInfo & { schedule: Schedule }, now = new Date()): string {
  const { schedule } = meeting;
  const { start, end } = startAndEnd(schedule);
  const url = meetingUrl(meeting.code);
  const repeat = rule(schedule);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Together//Meetings//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    // The same for every download of this meeting, so importing it again updates the event.
    `UID:${meeting.code}@together`,
    `DTSTAMP:${utc(now)}`,
    `DTSTART;TZID=${schedule.timeZone}:${local(start)}`,
    `DTEND;TZID=${schedule.timeZone}:${local(end)}`,
    ...(repeat ? [`RRULE:${repeat}`] : []),
    `SUMMARY:${text(meetingName(meeting))}`,
    `DESCRIPTION:${text(`Join the meeting: ${url}`)}`,
    `LOCATION:${text(url)}`,
    `URL:${url}`,
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    `DESCRIPTION:${text(meetingName(meeting))}`,
    "TRIGGER:-PT10M",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.map(fold).join("\r\n") + "\r\n";
}

/** Saves the meeting as an .ics file, which the calendar app opens. */
export function downloadIcs(meeting: MeetingInfo & { schedule: Schedule }) {
  const blob = new Blob([icsFor(meeting)], { type: "text/calendar;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${
    meetingName(meeting)
      .replace(/[^\w -]+/g, "")
      .trim() || "meeting"
  }.ics`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

/** Google Calendar's "new event" page, filled in with the meeting; the person saves it there. */
export function googleCalendarLink(meeting: MeetingInfo & { schedule: Schedule }): string {
  const { schedule } = meeting;
  const { start, end } = startAndEnd(schedule);
  const url = meetingUrl(meeting.code);
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: meetingName(meeting),
    dates: `${local(start)}/${local(end)}`,
    ctz: schedule.timeZone,
    details: `Join the meeting: ${url}`,
    location: url,
  });
  const repeat = rule(schedule);
  if (repeat) params.set("recur", `RRULE:${repeat}`);
  return `https://calendar.google.com/calendar/render?${params}`;
}
