// Talking to the signaling server's HTTP API (accounts and meetings).

import type {
  ApiError,
  FileLinkResponse,
  HistoryDetail,
  HistoryResponse,
  JoinTicket,
  MeetingRequest,
  MeetingResponse,
  MyMeetingsResponse,
  RoomId,
} from "@together/shared";

export const OFFLINE: ApiError = {
  error: "server-error",
  message: "Can't reach the server. Check your connection and try again.",
};

/** The ApiError in a failed response, or a generic one if the body is not one. */
export async function readError(res: Response): Promise<ApiError> {
  try {
    return (await res.json()) as ApiError;
  } catch {
    return { error: "server-error", message: `Something went wrong (HTTP ${res.status}). Please try again.` };
  }
}

/**
 * Sends a request to the API as the signed-in account, or as a guest (from useAuth().callApi), with
 * an optional JSON body. Rejects only when the server cannot be reached.
 */
export type CallApi = (path: string, method?: Method, body?: unknown) => Promise<Response>;

type Method = "GET" | "POST" | "PATCH" | "DELETE";

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

async function request<T>(callApi: CallApi, path: string, method: Method, body?: unknown): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await callApi(path, method, body);
  } catch {
    return { ok: false, error: OFFLINE };
  }
  if (!res.ok) return { ok: false, error: await readError(res) };
  // 204 No Content (a delete) has no body.
  return { ok: true, data: (res.status === 204 ? null : await res.json()) as T };
}

/** Starts a meeting, or schedules one (signed in); the server picks its code. */
export const createMeeting = (callApi: CallApi, details?: MeetingRequest) =>
  request<MeetingResponse>(callApi, "/meetings", "POST", details);

/** Changes a meeting's title or schedule (its creator only). */
export const updateMeeting = (callApi: CallApi, code: RoomId, changes: MeetingRequest) =>
  request<MeetingResponse>(callApi, `/meetings/${code}`, "PATCH", changes);

/** Deletes a meeting and its history (its creator only). */
export const deleteMeeting = (callApi: CallApi, code: RoomId) => request<null>(callApi, `/meetings/${code}`, "DELETE");

/** The signed-in account's scheduled meetings that are still to come, the soonest first. */
export const myMeetings = (callApi: CallApi) => request<MyMeetingsResponse>(callApi, "/meetings/mine", "GET");

/** Past meetings the account attended or created, newest first; `before` pages back. */
export const meetingHistory = (callApi: CallApi, before?: string) =>
  request<HistoryResponse>(callApi, `/meetings/history${before ? `?before=${encodeURIComponent(before)}` : ""}`, "GET");

/** A link that downloads a file shared in a past meeting, working for a few minutes. */
export const historyFileLink = (callApi: CallApi, id: string, fileId: string) =>
  request<FileLinkResponse>(
    callApi,
    `/meetings/history/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}`,
    "GET",
  );

/** A link that downloads a recording of a past meeting, working for a few minutes. */
export const historyRecordingLink = (callApi: CallApi, id: string, recordingId: string) =>
  request<FileLinkResponse>(
    callApi,
    `/meetings/history/${encodeURIComponent(id)}/recordings/${encodeURIComponent(recordingId)}`,
    "GET",
  );

/** One past meeting: who attended, its chat, notes and recordings, and (for its creator) analytics. */
export const historyDetail = (callApi: CallApi, id: string) =>
  request<HistoryDetail>(callApi, `/meetings/history/${encodeURIComponent(id)}`, "GET");

/** Whether a meeting exists (error "meeting-not-found" if not). */
export const findMeeting = (callApi: CallApi, code: RoomId) =>
  request<MeetingResponse>(callApi, `/meetings/${code}`, "GET");

/** A join token for one meeting, valid for a few minutes. */
export const fetchJoinTicket = (callApi: CallApi, code: RoomId) =>
  request<JoinTicket>(callApi, `/meetings/${code}/join`, "POST");
