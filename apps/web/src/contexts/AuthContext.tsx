"use client";

// The signed-in account, shared by every page.
//
// The access token lives only in memory (never in localStorage, where any script could read it).
// What keeps someone signed in across reloads is the refresh cookie: httpOnly, so scripts cannot read
// it, and sent only to the server's /auth routes. On load, and shortly before the access token
// expires, the cookie is exchanged for a new access token and a new cookie.

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { ApiError, AuthResponse, AuthUser, LoginRequest, SignupRequest } from "@together/shared";

import { OFFLINE, readError, type CallApi } from "@/lib/api";
import { SERVER_URL } from "@/lib/config";

export type AuthState = { status: "loading" } | { status: "signedOut" } | { status: "signedIn"; user: AuthUser };

type AuthContextValue = {
  auth: AuthState;
  /** Resolves with null on success, or the problem to show. */
  signUp: (input: SignupRequest) => Promise<ApiError | null>;
  logIn: (input: LoginRequest) => Promise<ApiError | null>;
  logOut: () => Promise<void>;
  /**
   * Calls the API with the access token when signed in, or as a guest. Waits for the first sign-in
   * check, so a signed-in person is never treated as a guest just because the page is still loading.
   */
  callApi: CallApi;
};

// Renew this long before the access token expires, so it is never used while expired.
const RENEW_EARLY_SECONDS = 60;
// If the server could not be reached when renewing, try again after this long.
const RETRY_SECONDS = 30;
// Lets other tabs of the app know someone signed in or out here.
const CHANNEL = "together-auth";

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}

async function post(path: string, body?: unknown): Promise<Response> {
  return fetch(SERVER_URL + path, {
    method: "POST",
    // Sends and stores the refresh cookie, although the server is on another port or subdomain.
    credentials: "include",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * Runs `fn` while no other tab of the app is renewing. Every tab shares one refresh cookie and each
 * cookie works only once, so two tabs renewing at the same moment would look like a stolen token.
 */
function oneTabAtATime<T>(fn: () => Promise<T>): Promise<T> {
  // The lock resolves with fn's result (the DOM typings wrap it in one Promise too many).
  if (typeof navigator !== "undefined" && navigator.locks)
    return navigator.locks.request("together-auth-refresh", fn) as unknown as Promise<T>;
  return fn();
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [auth, setAuth] = useState<AuthState>({ status: "loading" });
  const accessTokenRef = useRef<string | null>(null);
  const renewTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const renewingRef = useRef<Promise<void> | null>(null);
  /** Set once the first renewal has finished: from then on, the signed-in state is known. */
  const loadedRef = useRef(false);
  const channelRef = useRef<BroadcastChannel | null>(null);

  const signedOut = useCallback(() => {
    clearTimeout(renewTimerRef.current);
    accessTokenRef.current = null;
    setAuth({ status: "signedOut" });
  }, []);

  // `renew` and `apply` call each other (apply schedules the next renewal), so renew is read through a ref.
  const renewRef = useRef<() => Promise<void>>(async () => {});

  const apply = useCallback((result: AuthResponse) => {
    accessTokenRef.current = result.accessToken;
    setAuth({ status: "signedIn", user: result.user });
    clearTimeout(renewTimerRef.current);
    const delay = Math.max(result.expiresIn - RENEW_EARLY_SECONDS, 10) * 1000;
    renewTimerRef.current = setTimeout(() => void renewRef.current(), delay);
  }, []);

  /** Exchanges the refresh cookie for a new access token. One renewal at a time per tab. */
  const renew = useCallback(() => {
    renewingRef.current ??= oneTabAtATime(async () => {
      try {
        const res = await post("/auth/refresh");
        if (res.ok) apply((await res.json()) as AuthResponse);
        else if (res.status === 401) signedOut();
        else throw new Error(`HTTP ${res.status}`);
      } catch {
        // The server is unreachable or failing: keep the current state and try again shortly.
        setAuth((current) => (current.status === "loading" ? { status: "signedOut" } : current));
        clearTimeout(renewTimerRef.current);
        renewTimerRef.current = setTimeout(() => void renewRef.current(), RETRY_SECONDS * 1000);
      }
    }).finally(() => {
      renewingRef.current = null;
      loadedRef.current = true;
    });
    return renewingRef.current;
  }, [apply, signedOut]);

  useEffect(() => {
    renewRef.current = renew;
  }, [renew]);

  // On load: find out whether this browser is signed in. Also follow sign-ins and sign-outs in other tabs.
  useEffect(() => {
    void renew();
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL);
    channelRef.current = channel;
    if (channel)
      channel.onmessage = (event: MessageEvent<"signedIn" | "signedOut">) => {
        if (event.data === "signedOut") signedOut();
        else void renew();
      };
    return () => {
      channel?.close();
      channelRef.current = null;
      clearTimeout(renewTimerRef.current);
    };
  }, [renew, signedOut]);

  const signInWith = useCallback(
    async (path: string, input: unknown): Promise<ApiError | null> => {
      let res: Response;
      try {
        res = await oneTabAtATime(() => post(path, input));
      } catch {
        return OFFLINE;
      }
      if (!res.ok) return readError(res);
      apply((await res.json()) as AuthResponse);
      channelRef.current?.postMessage("signedIn");
      return null;
    },
    [apply],
  );

  const signUp = useCallback((input: SignupRequest) => signInWith("/auth/signup", input), [signInWith]);
  const logIn = useCallback((input: LoginRequest) => signInWith("/auth/login", input), [signInWith]);

  const logOut = useCallback(async () => {
    try {
      await oneTabAtATime(() => post("/auth/logout"));
    } catch {
      // Signed out here regardless; the sign-in expires on the server by itself.
    }
    signedOut();
    channelRef.current?.postMessage("signedOut");
  }, [signedOut]);

  const callApi = useCallback<CallApi>(
    async (path, method = "POST", body) => {
      // Pages' effects run before this provider's, so the first call may come before the first renewal.
      if (!loadedRef.current) await renew();
      const send = () => {
        const token = accessTokenRef.current;
        const headers: Record<string, string> = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        if (body !== undefined) headers["Content-Type"] = "application/json";
        // No cookies: these routes identify the caller by the access token alone.
        return fetch(SERVER_URL + path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      };
      const res = await send();
      if (res.status !== 401 || !accessTokenRef.current) return res;
      // The token expired before its renewal ran (e.g. the computer slept), or the account is gone.
      // Renew (which signs out if the sign-in has ended) and try once more.
      await renew();
      return send();
    },
    [renew],
  );

  return <AuthContext.Provider value={{ auth, signUp, logIn, logOut, callApi }}>{children}</AuthContext.Provider>;
}
