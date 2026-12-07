// Talking to the signaling server's HTTP API (accounts and meetings).

import type { ApiError, JoinTicket, MeetingResponse, RoomId } from "@together/shared";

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
 * Sends a request to the API as the signed-in account, or as a guest (from useAuth().callApi).
 * Rejects only when the server cannot be reached.
 */
export type CallApi = (path: string, method?: "GET" | "POST") => Promise<Response>;

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

async function request<T>(callApi: CallApi, path: string, method: "GET" | "POST"): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await callApi(path, method);
  } catch {
    return { ok: false, error: OFFLINE };
  }
  if (!res.ok) return { ok: false, error: await readError(res) };
  return { ok: true, data: (await res.json()) as T };
}

/** Starts a meeting; the server picks its code. */
export const createMeeting = (callApi: CallApi) => request<MeetingResponse>(callApi, "/meetings", "POST");

/** Whether a meeting exists (error "meeting-not-found" if not). */
export const findMeeting = (callApi: CallApi, code: RoomId) =>
  request<MeetingResponse>(callApi, `/meetings/${code}`, "GET");

/** A join token for one meeting, valid for a few minutes. */
export const fetchJoinTicket = (callApi: CallApi, code: RoomId) =>
  request<JoinTicket>(callApi, `/meetings/${code}/join`, "POST");
