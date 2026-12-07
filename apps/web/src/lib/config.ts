/** The signaling server, which also serves the account API (/auth/…). */
export const SERVER_URL = (process.env.NEXT_PUBLIC_SIGNALING_URL ?? "http://localhost:5000").replace(/\/$/, "");
