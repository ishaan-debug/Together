"use client";

// Meeting history (roadmap 3.5): past meetings the signed-in person attended or created, and for each
// one who was there and what was said in the chat. Kept for 90 days by default (HISTORY_RETENTION_DAYS).

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ChatText, DownloadSimple, Users } from "@phosphor-icons/react";
import type { HistoryDetail, HistorySummary } from "@together/shared";

import { useAuth } from "@/contexts/AuthContext";
import { historyDetail, historyFileLink, meetingHistory } from "@/lib/api";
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

  const download = async (fileId: string) => {
    setFileProblem(null);
    const result = await historyFileLink(callApi, id, fileId);
    if (!result.ok) return setFileProblem(result.error.message);
    // The link answers "download this", so the page stays put.
    const link = document.createElement("a");
    link.href = result.data.url;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  useEffect(() => {
    if (!signedIn) return;
    let current = true;
    void historyDetail(callApi, id).then((result) => {
      if (!current) return;
      if (result.ok) setDetail(result.data);
      else setError(result.error.message);
    });
    return () => {
      current = false;
    };
  }, [signedIn, callApi, id]);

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
          </>
        )}
      </div>
    </main>
  );
}
