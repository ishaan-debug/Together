"use client";

// Meeting analytics (roadmap 3.10), shown on a past meeting's page to the person who created it: how
// long it lasted, how many people were in it over time, how long each person talked, and how good
// each person's connection was. The server measures all of it (talk time from microphone levels,
// quality from its own connection checks), so no page can report better or worse numbers.

import { useState } from "react";
import type { HistoryAnalytics, HistoryDetail } from "@together/shared";

import classes from "@/styles/components/meetingAnalytics.module.scss";

// The reference chart palette: one series colour, and the reserved status colours for quality.
const SERIES = "#257de0";
const QUALITY = [
  { key: "good", label: "Good", color: "#0aac23" },
  { key: "weak", label: "Weak", color: "#fbb315" },
  { key: "poor", label: "Poor", color: "#f18a59" },
] as const;

const timeOnly = (ms: number) => new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(new Date(ms));

/** "45 s", "12 min", "1 h 5 min". */
export function duration(seconds: number) {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
}

/** How many people were in the meeting from each moment on: a step for every arrival and departure. */
function attendanceSteps(people: HistoryAnalytics["people"], start: number, end: number) {
  const changes: { at: number; delta: number }[] = [];
  for (const p of people) {
    changes.push({ at: Math.max(start, Date.parse(p.joinedAt)), delta: 1 });
    changes.push({ at: Math.min(end, p.leftAt ? Date.parse(p.leftAt) : end), delta: -1 });
  }
  // Departures before arrivals at the same moment, so a quick rejoin doesn't count someone twice.
  changes.sort((a, b) => a.at - b.at || a.delta - b.delta);
  const steps = [{ at: start, count: 0 }];
  let count = 0;
  for (const c of changes) {
    count += c.delta;
    if (steps.at(-1)!.at === c.at) steps.at(-1)!.count = count;
    else steps.push({ at: c.at, count });
  }
  return steps;
}

const W = 560;
const H = 140;
const PAD = { left: 28, right: 8, top: 10, bottom: 22 };

function AttendanceChart({ people, start, end }: { people: HistoryAnalytics["people"]; start: number; end: number }) {
  const steps = attendanceSteps(people, start, end);
  const peak = Math.max(1, ...steps.map((s) => s.count));
  const x = (at: number) => PAD.left + ((at - start) / Math.max(1, end - start)) * (W - PAD.left - PAD.right);
  const y = (n: number) => PAD.top + (1 - n / peak) * (H - PAD.top - PAD.bottom);
  let path = `M ${x(start)} ${y(0)}`;
  steps.forEach((s, i) => {
    path += ` H ${x(s.at)} V ${y(s.count)}`;
    if (i === steps.length - 1) path += ` H ${x(end)}`;
  });
  const ticks = peak <= 4 ? Array.from({ length: peak + 1 }, (_, i) => i) : [0, Math.round(peak / 2), peak];
  return (
    <svg
      className={classes.chart}
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={`At most ${peak} ${peak === 1 ? "person" : "people"} at once`}
      data-testid="attendance-chart"
    >
      {ticks.map((t) => (
        <g key={t}>
          <line x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} className={classes.grid} />
          <text x={PAD.left - 6} y={y(t)} className={classes.axis} textAnchor="end" dominantBaseline="middle">
            {t}
          </text>
        </g>
      ))}
      <text x={PAD.left} y={H - 4} className={classes.axis}>
        {timeOnly(start)}
      </text>
      <text x={W - PAD.right} y={H - 4} className={classes.axis} textAnchor="end">
        {timeOnly(end)}
      </text>
      <path d={path} fill="none" stroke={SERIES} strokeWidth={2} strokeLinejoin="round" />
      {/* Hover any stretch to read how many were there and when. */}
      {steps.map((s, i) => {
        const until = steps[i + 1]?.at ?? end;
        if (until <= s.at) return null;
        return (
          <rect
            key={i}
            x={x(s.at)}
            width={Math.max(1, x(until) - x(s.at))}
            y={PAD.top}
            height={H - PAD.top - PAD.bottom}
            className={classes.hit}
          >
            <title>{`${timeOnly(s.at)}–${timeOnly(until)}: ${s.count} ${s.count === 1 ? "person" : "people"}`}</title>
          </rect>
        );
      })}
    </svg>
  );
}

export default function MeetingAnalytics({ detail }: { detail: HistoryDetail }) {
  const { analytics } = detail;
  // A meeting still going on is shown up to when the page opened. Its numbers fill in as people leave.
  const [opened] = useState(() => Date.now());
  if (!analytics) return null;
  const start = Date.parse(detail.startedAt);
  const end = detail.endedAt ? Date.parse(detail.endedAt) : opened;
  const people = analytics.people;
  const mostTalk = Math.max(1, ...people.map((p) => p.talkSeconds));
  const totalTalk = people.reduce((sum, p) => sum + p.talkSeconds, 0);

  return (
    <section className={classes.analytics} data-testid="analytics">
      <h2>Analytics</h2>
      <p className={classes.note}>Only you see these, as the meeting&apos;s creator.</p>
      <dl className={classes.figures}>
        <div>
          <dt>Length</dt>
          <dd>{duration((end - start) / 1000)}</dd>
        </div>
        <div>
          <dt>People</dt>
          <dd>{people.length}</dd>
        </div>
        <div>
          <dt>Talking</dt>
          <dd>{duration(totalTalk)}</dd>
        </div>
      </dl>

      <h3>People in the meeting</h3>
      <AttendanceChart people={people} start={start} end={end} />

      <h3>Talk time and connection</h3>
      <div className={classes.legend} aria-hidden>
        {QUALITY.map((q) => (
          <span key={q.key}>
            <i style={{ background: q.color }} /> {q.label} connection
          </span>
        ))}
      </div>
      <table className={classes.people}>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Talk time</th>
            <th scope="col">Connection</th>
          </tr>
        </thead>
        <tbody>
          {people.map((p, i) => {
            const checks = p.quality.good + p.quality.weak + p.quality.poor;
            const share = (n: number) => (checks ? Math.round((n / checks) * 100) : 0);
            const summary = checks
              ? QUALITY.map((q) => `${share(p.quality[q.key])}% ${q.label.toLowerCase()}`).join(", ")
              : "not measured";
            return (
              <tr key={i} data-testid="analytics-person">
                <th scope="row">
                  {p.name}
                  {p.guest && <span className={classes.muted}> (guest)</span>}
                </th>
                <td>
                  <div className={classes.bar} title={`${p.name} talked for ${duration(p.talkSeconds)}`}>
                    <span style={{ width: `${(p.talkSeconds / mostTalk) * 100}%`, background: SERIES }} />
                  </div>
                  <span className={classes.value} data-testid="talk-time">
                    {duration(p.talkSeconds)}
                  </span>
                </td>
                <td>
                  {checks > 0 ? (
                    <div className={classes.stack} title={`${p.name}: ${summary}`}>
                      {QUALITY.map((q) =>
                        p.quality[q.key] > 0 ? (
                          <span key={q.key} style={{ flexGrow: p.quality[q.key], background: q.color }} />
                        ) : null,
                      )}
                    </div>
                  ) : null}
                  <span className={classes.value} data-testid="quality">
                    {summary}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
