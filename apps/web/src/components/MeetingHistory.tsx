"use client";

// Meeting history (roadmap 3.5): past meetings the signed-in person attended or created, and for each
// one who was there, what was said in the chat, the notes and files (3.7), its recordings and their
// transcripts (3.8, 3.9), and for the meeting's creator its analytics (3.10). Kept for 90 days by
// default (HISTORY_RETENTION_DAYS); recordings for 30 (RECORDING_RETENTION_DAYS).

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ChatText, DownloadSimple, Users } from "@phosphor-icons/react";
import type { HistoryDetail, HistoryRecording, HistorySummary } from "@together/shared";

import MeetingAnalytics, { duration } from "./MeetingAnalytics";

import { useAuth } from "@/contexts/AuthContext";
import { historyDetail, historyFileLink, historyRecordingLink, meetingHistory } from "@/lib/api";
import { formatBytes } from "@/lib/upload";
import classes from "@/styles/pages/meetingsPage.module.scss";

const dateTime = (iso: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
const timeOnly = (iso: string) => new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(new Date(iso));

/** "45 min", "1 h 5 min", or "going on now". */
function length(s: HistorySummary) {
  if (!s.endedAt) return "going on now";
  const minutes = Math.max(1, Math.round((Date.parse(s.endedAt) - Date.parse(s.startedAt)) / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
}

/** How often a page waiting for a recording to be ready looks again. */
const REFRESH_MS = 10_000;

/** "1:05" or "1:02:05", from the start of the recording. */
function clock(seconds: number) {
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = `${String(s % 60).padStart(2, "0")}`;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${rest}` : `${m}:${rest}`;
}

const RECORDING_STATUS: Record<HistoryRecording["status"], string> = {
  recording: "Still recording",
  processing: "Being prepared. This takes a few minutes after the meeting.",
  ready: "",
  failed: "This recording could not be made.",
};

function RecordingItem({ recording: r, onDownload }: { recording: HistoryRecording; onDownload: () => void }) {
  const t = r.transcript;
  return (
    <li className={classes.recordingItem} data-testid="history-recording">
      <div className={classes.attendee}>
        <span>
          {timeOnly(r.startedAt)}
          {r.endedAt && ` – ${timeOnly(r.endedAt)}`}
          <span className={classes.muted}> · started by {r.by}</span>
        </span>
        {r.status === "ready" ? (
          <button type="button" className={classes.quiet} onClick={onDownload} data-testid="recording-download">
            <DownloadSimple weight="bold" aria-hidden /> Download
            {r.duration !== null && ` (${duration(r.duration)}${r.size !== null ? `, ${formatBytes(r.size)}` : ""})`}
          </button>
        ) : (
          <span className={classes.muted} data-testid="recording-status">
            {RECORDING_STATUS[r.status]}
          </span>
        )}
      </div>
      <p className={classes.muted}>Deleted on {dateTime(r.expiresAt)}.</p>
      {t.status === "pending" && r.status !== "failed" && <p className={classes.muted}>Transcribing…</p>}
      {t.status === "failed" && <p className={classes.muted}>The transcript could not be made.</p>}
      {t.status === "ready" && (
        <details className={classes.transcript}>
          <summary>Transcript{t.segments.length === 0 && " (no speech was recognised)"}</summary>
          <ol data-testid="transcript">
            {t.segments.map((s, i) => (
              <li key={i}>
                <span className={classes.muted}>{clock(s.start)}</span> <strong>{s.name}:</strong> {s.text}
              </li>
            ))}
          </ol>
        </details>
      )}
    </li>
  );
}

const SignedOut = ({ next }: { next: string }) => (
  <main className={classes.page}>
    <div className={classes.card}>
      <Link href="/" className={classes.back}>
        <ArrowLeft aria-hidden /> Back
      </Link>
      <h1>Meeting history</h1>
      <p>
        <Link href={`/login?next=${encodeURIComponent(next)}`}>Sign in</Link> to see the meetings you were in. Meetings
        you join as a guest are not kept in a history you can see.
      </p>
    </div>
  </main>
);

export function HistoryList() {
  const { auth, callApi } = useAuth();
  const [sessions, setSessions] = useState<HistorySummary[] | null>(null);
  const [more, setMore] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const signedIn = auth.status === "signedIn";

  const load = useCallback(
    async (before?: string) => {
      const result = await meetingHistory(callApi, before);
      if (!result.ok) return setError(result.error.message);
      setError(null);
      setSessions((list) => (before ? [...(list ?? []), ...result.data.sessions] : result.data.sessions));
      setMore(result.data.more);
    },
    [callApi],
  );

  useEffect(() => {
    if (!signedIn) return;
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [signedIn, load]);

  if (auth.status === "loading") return <main className={classes.page} />;
  if (auth.status === "signedOut") return <SignedOut next="/history" />;

  return (
    <main className={classes.page}>
      <div className={classes.card}>
        <Link href="/meetings" className={classes.back}>
          <ArrowLeft aria-hidden /> My meetings
        </Link>
        <h1>Meeting history</h1>
        {error && (
          <p className={classes.formError} role="alert">
            {error}
          </p>
        )}
        {sessions === null && !error && <p className={classes.muted}>Loading…</p>}
        {sessions?.length === 0 && <p className={classes.muted}>No meetings yet.</p>}
        <ul className={classes.list}>
          {sessions?.map((s) => (
            <li key={s.id}>
              <Link href={`/history/${s.id}`} className={classes.historyRow}>
                <div className={classes.meetingInfo}>
                  <strong>{s.title ?? "Untitled meeting"}</strong>
                  <span>
                    {dateTime(s.startedAt)} · {length(s)}
                  </span>
                </div>
                <span className={classes.counts}>
                  <Users aria-label="People" /> {s.attendeeCount}
                  <ChatText aria-label="Messages" /> {s.messageCount}
                </span>
              </Link>
            </li>
          ))}
        </ul>
        {more && (
          <button type="button" className={classes.quiet} onClick={() => void load(more)}>
            Show older
          </button>
        )}
      </div>
    </main>
  );
}

export function HistoryEntry({ id }: { id: string }) {
  const { auth, callApi } = useAuth();
  const [detail, setDetail] = useState<HistoryDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fileProblem, setFileProblem] = useState<string | null>(null);
  const signedIn = auth.status === "signedIn";

  const [recordingProblem, setRecordingProblem] = useState<string | null>(null);

  /** Follows a download link; the link answers "download this", so the page stays put. */
  const follow = (url: string) => {
    const link = document.createElement("a");
    link.href = url;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const downloadRecording = async (recordingId: string) => {
    setRecordingProblem(null);
    const result = await historyRecordingLink(callApi, id, recordingId);
    if (!result.ok) return setRecordingProblem(result.error.message);
    follow(result.data.url);
  };

  const download = async (fileId: string) => {
    setFileProblem(null);
    const result = await historyFileLink(callApi, id, fileId);
    if (!result.ok) return setFileProblem(result.error.message);
    follow(result.data.url);
  };

  // A recording still being made into a video, or transcribed: look again every few seconds.
  const preparing = detail?.recordings.some(
    (r) => r.status === "recording" || r.status === "processing" || r.transcript.status === "pending",
  );
  const [refreshes, setRefreshes] = useState(0);
  useEffect(() => {
    if (!preparing) return;
    const timer = setTimeout(() => setRefreshes((n) => n + 1), REFRESH_MS);
    return () => clearTimeout(timer);
  }, [preparing, detail]);

  useEffect(() => {
    if (!signedIn) return;
    let current = true;
    void historyDetail(callApi, id).then((result) => {
      if (!current) return;
      if (result.ok) setDetail(result.data);
      // A refresh that fails keeps what is shown.
      else if (refreshes === 0) setError(result.error.message);
    });
    return () => {
      current = false;
    };
  }, [signedIn, callApi, id, refreshes]);

  if (auth.status === "loading") return <main className={classes.page} />;
  if (auth.status === "signedOut") return <SignedOut next={`/history/${id}`} />;

  return (
    <main className={classes.page}>
      <div className={classes.card}>
        <Link href="/history" className={classes.back}>
          <ArrowLeft aria-hidden /> History
        </Link>
        {error && (
          <p className={classes.formError} role="alert">
            {error}
          </p>
        )}
        {!detail && !error && <p className={classes.muted}>Loading…</p>}
        {detail && (
          <>
            <h1>{detail.title ?? "Untitled meeting"}</h1>
            <p className={classes.muted}>
              {dateTime(detail.startedAt)}
              {detail.endedAt && ` – ${timeOnly(detail.endedAt)}`} · {length(detail)} · {detail.code}
            </p>

            <h2 className={classes.subheading}>Who was there ({detail.attendees.length})</h2>
            <ul className={classes.list}>
              {detail.attendees.map((a, i) => (
                <li key={i} className={classes.attendee}>
                  <span>
                    {a.name}
                    {a.guest && <span className={classes.muted}> (guest)</span>}
                  </span>
                  <span className={classes.muted}>
                    {timeOnly(a.joinedAt)}
                    {a.leftAt && ` – ${timeOnly(a.leftAt)}`}
                  </span>
                </li>
              ))}
            </ul>

            {detail.recordings.length > 0 && (
              <>
                <h2 className={classes.subheading}>Recordings</h2>
                {recordingProblem && (
                  <p className={classes.formError} role="alert">
                    {recordingProblem}
                  </p>
                )}
                <ul className={classes.list}>
                  {detail.recordings.map((r) => (
                    <RecordingItem key={r.id} recording={r} onDownload={() => void downloadRecording(r.id)} />
                  ))}
                </ul>
              </>
            )}

            <h2 className={classes.subheading}>Notes</h2>
            {detail.notes ? (
              <p className={classes.chatText} data-testid="history-notes">
                {detail.notes}
              </p>
            ) : (
              <p className={classes.muted}>No notes were taken.</p>
            )}

            <h2 className={classes.subheading}>Chat ({detail.chat.length})</h2>
            {fileProblem && (
              <p className={classes.formError} role="alert">
                {fileProblem}
              </p>
            )}
            {detail.chat.length === 0 && <p className={classes.muted}>Nobody wrote in the chat.</p>}
            <ol className={classes.chat}>
              {detail.chat.map((m) => (
                <li key={m.id}>
                  <div className={classes.chatMeta}>
                    <strong>{m.name}</strong> <span className={classes.muted}>{timeOnly(m.sentAt)}</span>
                  </div>
                  {m.text && <p className={classes.chatText}>{m.text}</p>}
                  {m.file && (
                    <button
                      type="button"
                      className={classes.quiet}
                      onClick={() => void download(m.file!.id)}
                      data-testid="history-file"
                    >
                      <DownloadSimple weight="bold" aria-hidden /> {m.file.name}{" "}
                      <span className={classes.muted}>({formatBytes(m.file.size)})</span>
                    </button>
                  )}
                </li>
              ))}
            </ol>

            <MeetingAnalytics detail={detail} />
          </>
        )}
      </div>
    </main>
  );
}
