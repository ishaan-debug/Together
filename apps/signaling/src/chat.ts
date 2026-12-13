// Chat in a meeting.
//
// Each room keeps its most recent messages in memory while it is open, so someone who joins late or
// reloads the page sees the conversation. They go when the last person leaves (rooms.ts calls
// forgetChat). Saving chat beyond the meeting comes with meeting history (roadmap 3.5).
//
// A message's ID, time, sender and name are set here; only its text comes from the browser, cleaned
// by the same rule the message box uses (cleanChatText in @together/shared).

import { randomUUID } from "node:crypto";
import { cleanChatText, type ChatError, type ChatMessage, type ParticipantId, type RoomId } from "@together/shared";

import { allowEvent, type RecentTimes } from "./limits.js";

/** How many messages a room keeps for people who join later. Older ones drop off. */
export const CHAT_HISTORY_LENGTH = 200;

/** Each person may send this many messages in any window of this length; more are refused ("too-fast"). */
export const CHAT_BURST = 5;
export const CHAT_WINDOW_MS = 5000;

const history = new Map<RoomId, ChatMessage[]>();

/** The room's recent messages, oldest first. */
export function chatHistory(roomId: RoomId): ChatMessage[] {
  return history.get(roomId) ?? [];
}

/** The room has emptied: its chat goes with it. */
export function forgetChat(roomId: RoomId) {
  history.delete(roomId);
}

/**
 * Checks and records a message from someone in a room. Returns the message to send to the room, or
 * why it was refused. Refused messages do not count towards the limit.
 */
export function postChat(
  roomId: RoomId,
  sender: { id: ParticipantId; name: string; chatTimes: RecentTimes },
  payload: unknown,
  now = Date.now(),
): ChatMessage | ChatError {
  const text = cleanChatText((payload as { text?: unknown } | null)?.text);
  if (text === null) return "invalid";
  if (!allowEvent(sender.chatTimes, CHAT_BURST, CHAT_WINDOW_MS, now)) return "too-fast";

  const message: ChatMessage = { id: randomUUID(), from: sender.id, name: sender.name, text, sentAt: now };
  const messages = history.get(roomId) ?? [];
  messages.push(message);
  if (messages.length > CHAT_HISTORY_LENGTH) messages.splice(0, messages.length - CHAT_HISTORY_LENGTH);
  history.set(roomId, messages);
  return message;
}
