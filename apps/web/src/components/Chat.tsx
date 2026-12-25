"use client";

import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type KeyboardEvent,
  type SetStateAction,
} from "react";
import { DownloadSimple, FileArrowUp, Paperclip, PaperPlaneRight, X } from "@phosphor-icons/react";
import { CHAT_MESSAGE_MAX_LENGTH, cleanChatText, type ChatMessage, type FileError } from "@together/shared";

import { useSocketContext, type SendChatError, type ShareFileError } from "@/contexts/SocketContext";
import { formatBytes } from "@/lib/upload";
import panel from "@/styles/components/panel.module.scss";
import classes from "@/styles/components/chat.module.scss";

/** A new name-and-time heading starts when the sender changes, or after this long. */
const GROUP_GAP_MS = 5 * 60 * 1000;
/** The character count appears once a message gets this close to the limit. */
const COUNT_FROM = CHAT_MESSAGE_MAX_LENGTH - 100;

const SEND_PROBLEMS: Record<SendChatError, string> = {
  invalid: `Messages can be up to ${CHAT_MESSAGE_MAX_LENGTH} characters.`,
  "too-fast": "You're sending messages too quickly. Wait a moment, then try again.",
  "not-in-room": "Couldn't send while reconnecting. Try again in a moment.",
  offline: "Couldn't send. Check your connection, then try again.",
};

const shareProblem = (error: ShareFileError, maxBytes: number): string =>
  ({
    "too-large": `Files can be up to ${formatBytes(maxBytes)}.`,
    "too-many": "This meeting already holds as many files as it can.",
    "too-fast": "You're sharing too quickly. Wait a moment, then try again.",
    "upload-failed": "The file couldn't be uploaded. Try again.",
    unavailable: "Files can't be shared right now. Try again later.",
    offline: "Couldn't share. Check your connection, then try again.",
    "not-in-room": "Couldn't share while reconnecting. Try again in a moment.",
    "not-uploaded": "The file couldn't be uploaded. Try again.",
    "not-found": "The file couldn't be shared. Try again.",
    invalid: "That file can't be shared.",
  })[error];

const DOWNLOAD_PROBLEMS: Record<FileError | "offline", string> = {
  "not-found": "That file is no longer available.",
  unavailable: "Files can't be downloaded right now. Try again later.",
  offline: "Couldn't download. Check your connection, then try again.",
  "not-in-room": "Couldn't download while reconnecting.",
  "too-fast": "Too many downloads at once. Wait a moment.",
  invalid: "That file is no longer available.",
  "too-large": "That file is no longer available.",
  "too-many": "That file is no longer available.",
  "not-uploaded": "That file is no longer available.",
};

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const chatTime = (sentAt: number) => timeFormat.format(sentAt);

// Links: http(s) addresses up to the next space, without punctuation that usually ends a sentence.
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"]+/gi;
const TRAILING_PUNCTUATION = /[.,!?;:'")\]}]+$/;

/** The text with web addresses as links. Everything else stays plain text: no HTML, no formatting. */
function linkify(text: string) {
  const parts: (string | { href: string; text: string })[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = match[0].replace(TRAILING_PUNCTUATION, "");
    let href: string | null = null;
    try {
      const url = new URL(raw);
      if (url.protocol === "http:" || url.protocol === "https:") href = url.href;
    } catch {
      // Not a valid address after all: left as text.
    }
    if (!href) continue;
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push({ href, text: raw });
    last = match.index + raw.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts.map((part, i) =>
    typeof part === "string" ? (
      <Fragment key={i}>{part}</Fragment>
    ) : (
      <a key={i} href={part.href} target="_blank" rel="noopener noreferrer nofollow">
        {part.text}
      </a>
    ),
  );
}

/**
 * The meeting's chat: messages to everyone in the room, and a box to write one. The draft is kept by
 * the control bar, so closing the panel does not lose it.
 */
const Chat = ({
  onClose,
  draft,
  setDraft,
}: {
  onClose: () => void;
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
}) => {
  const { chat, self, sendChat, serverOnline, files, shareFile, downloadFile } = useSocketContext();
  const [problem, setProblem] = useState<string | null>(null);
  /** The file being uploaded, and how far along (0–1). */
  const [uploading, setUploading] = useState<{ name: string; progress: number } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  /** Whether the list was scrolled to the end, so new messages keep it there (but don't yank it back). */
  const atEndRef = useRef(true);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => inputRef.current?.focus(), []);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (list && atEndRef.current) list.scrollTop = list.scrollHeight;
  }, [chat.length]);

  const onScroll = () => {
    const list = listRef.current;
    if (list) atEndRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  };

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    const text = cleanChatText(draft);
    if (!text || !serverOnline) return;
    // The box empties at once, so the next message can be written while this one is on its way
    // (the server keeps them in the order they were sent).
    setDraft("");
    setProblem(null);
    atEndRef.current = true;
    const error = await sendChat(text);
    if (!error) return;
    // A failed message comes back to the box to send again, unless something new is being written.
    setDraft((current) => (current === "" ? text : current));
    setProblem(SEND_PROBLEMS[error]);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends; Shift+Enter starts a new line. Not while an input method is composing a character.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  const canSend = serverOnline && cleanChatText(draft) !== null;

  /** Shares the chosen file, with whatever is in the box as its message. */
  const share = async (file: File | undefined) => {
    if (fileRef.current) fileRef.current.value = "";
    if (!file || !files || uploading) return;
    if (file.size > files.maxBytes) return setProblem(shareProblem("too-large", files.maxBytes));
    if (file.size === 0) return setProblem("That file is empty.");
    const text = cleanChatText(draft) ?? "";
    setProblem(null);
    setUploading({ name: file.name, progress: 0 });
    atEndRef.current = true;
    const error = await shareFile(file, text, (progress) => setUploading({ name: file.name, progress }));
    setUploading(null);
    if (error) return setProblem(shareProblem(error, files.maxBytes));
    // The message went with the file.
    if (text) setDraft((current) => (cleanChatText(current) === text ? "" : current));
  };

  const download = async (fileId: string) => {
    setProblem(null);
    const error = await downloadFile(fileId);
    if (error) setProblem(DOWNLOAD_PROBLEMS[error]);
  };

  return (
    <div id="chat" className={`${panel.panel} ${classes.chat}`} role="dialog" aria-label="Chat">
      <div className={panel.header}>
        <h2>Chat</h2>
        <button className={panel.close} aria-label="Close the chat" onClick={onClose}>
          <X weight="bold" />
        </button>
      </div>
      <p className={classes.note}>
        Messages{files ? " and files" : ""} go to everyone in the meeting, including people who join later. Signed-in
        attendees can see them in their meeting history for 90 days.
      </p>
      <ol ref={listRef} className={classes.messages} role="log" aria-label="Messages" onScroll={onScroll}>
        {chat.length === 0 && <li className={classes.empty}>No messages yet.</li>}
        {chat.map((m, i) => (
          <Message
            key={m.id}
            message={m}
            mine={m.from === self?.id}
            previous={chat[i - 1]}
            onDownload={(id) => void download(id)}
          />
        ))}
      </ol>
      <form className={classes.form} onSubmit={send}>
        <label className={classes.visuallyHidden} htmlFor="chat-input">
          Message to everyone
        </label>
        <textarea
          id="chat-input"
          ref={inputRef}
          rows={2}
          value={draft}
          maxLength={CHAT_MESSAGE_MAX_LENGTH}
          placeholder={serverOnline ? "Send a message to everyone" : "Reconnecting…"}
          disabled={!serverOnline}
          onChange={(e) => {
            setDraft(e.target.value);
            setProblem(null);
          }}
          onKeyDown={onKeyDown}
        />
        {files && (
          <>
            <input
              ref={fileRef}
              type="file"
              className={classes.visuallyHidden}
              id="chat-file"
              tabIndex={-1}
              onChange={(e) => void share(e.target.files?.[0])}
            />
            <button
              type="button"
              className={classes.attach}
              aria-label={`Share a file (up to ${formatBytes(files.maxBytes)})`}
              title={`Share a file (up to ${formatBytes(files.maxBytes)})`}
              disabled={!serverOnline || uploading !== null}
              onClick={() => fileRef.current?.click()}
            >
              <Paperclip weight="bold" />
            </button>
          </>
        )}
        <button type="submit" className={classes.send} aria-label="Send message" disabled={!canSend}>
          <PaperPlaneRight weight="bold" />
        </button>
      </form>
      <div className={classes.footer}>
        {uploading && (
          <p className={classes.uploading} aria-live="polite">
            <FileArrowUp weight="bold" aria-hidden /> Sharing {uploading.name}… {Math.round(uploading.progress * 100)}%
          </p>
        )}
        {problem && (
          <p className={classes.problem} role="alert">
            {problem}
          </p>
        )}
        {draft.length >= COUNT_FROM && (
          <p className={classes.count} aria-live="polite">
            {draft.length} / {CHAT_MESSAGE_MAX_LENGTH}
          </p>
        )}
      </div>
    </div>
  );
};

/** One message, under its sender's name and time unless it follows straight on from theirs. */
const Message = ({
  message,
  mine,
  previous,
  onDownload,
}: {
  message: ChatMessage;
  mine: boolean;
  previous?: ChatMessage;
  onDownload: (fileId: string) => void;
}) => {
  const continues = previous?.from === message.from && message.sentAt - previous.sentAt < GROUP_GAP_MS;
  return (
    <li
      className={`${classes.message} ${mine ? classes.mine : ""}`}
      data-testid="chat-message"
      data-from={message.from}
    >
      {!continues && (
        <div className={classes.meta}>
          <span className={classes.name}>{mine ? "You" : message.name}</span>{" "}
          <time dateTime={new Date(message.sentAt).toISOString()}>{chatTime(message.sentAt)}</time>
        </div>
      )}
      {message.text && <p className={classes.text}>{linkify(message.text)}</p>}
      {message.file && (
        <button
          type="button"
          className={classes.file}
          onClick={() => onDownload(message.file!.id)}
          data-testid="chat-file"
          title={`Download ${message.file.name}`}
        >
          <DownloadSimple weight="bold" aria-hidden />
          <span className={classes.fileName}>{message.file.name}</span>
          <span className={classes.fileSize}>{formatBytes(message.file.size)}</span>
        </button>
      )}
    </li>
  );
};

export default Chat;
