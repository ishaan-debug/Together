// Runtime configuration, read once from environment variables at startup.

import { availableParallelism } from "node:os";
import { isIP } from "node:net";

const isProduction = process.env.NODE_ENV === "production";

function parsePort(raw: string | undefined, fallback: number, name = "PORT"): number {
  if (raw === undefined || raw === "") return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${name} "${raw}": expected an integer between 1 and 65535`);
  }
  return port;
}

/** "*" allows any origin; otherwise a comma-separated list of allowed origins. */
function parseOrigins(raw: string | undefined): string | string[] {
  if (raw === undefined || raw.trim() === "" || raw.trim() === "*") return "*";
  return parseList(raw);
}

function parseList(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** A list setting; an empty value turns it off, and an unset one uses the fallback. */
function listSetting(name: string, fallback: string[]): string[] {
  const raw = process.env[name];
  return raw === undefined ? fallback : parseList(raw);
}

function parseUrls(name: string, scheme: RegExp, fallback: string[]): string[] {
  const urls = listSetting(name, fallback);
  for (const url of urls) {
    if (!scheme.test(url)) throw new Error(`Invalid ${name} entry "${url}": expected ${scheme.source}…`);
  }
  return urls;
}

function parseInteger(name: string, fallback: number, min: number, unit: string): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min)
    throw new Error(`Invalid ${name} "${raw}": expected ${unit}, at least ${min}`);
  return value;
}

const parseSeconds = (name: string, fallback: number, min: number) =>
  parseInteger(name, fallback, min, "whole seconds");
const parseCount = (name: string, fallback: number, min: number) => parseInteger(name, fallback, min, "a whole number");

function parsePolicy(raw: string | undefined): "all" | "relay" {
  if (raw === undefined || raw === "" || raw === "all") return "all";
  if (raw === "relay") return "relay";
  throw new Error(`Invalid ICE_TRANSPORT_POLICY "${raw}": expected "all" or "relay"`);
}

// In development, use the coturn from compose.yaml with its default secret. Production must set both.
const DEV_TURN_URLS = ["turn:127.0.0.1:3478?transport=udp", "turn:127.0.0.1:3478?transport=tcp"];
const DEV_TURN_SECRET = "together-dev-turn-secret";

const turnUrls = parseUrls("TURN_URLS", /^turns?:/, isProduction ? [] : DEV_TURN_URLS);
const turnSecret = process.env.TURN_SECRET || (isProduction ? "" : DEV_TURN_SECRET);
if (turnUrls.length > 0 && !turnSecret) {
  throw new Error("TURN_URLS is set but TURN_SECRET is not: the server needs it to issue TURN credentials");
}

// In development, use the PostgreSQL from compose.yaml with its default login. Production must set it.
const DEV_DATABASE_URL = "postgres://together:together-dev@localhost:5433/together";

function parseDatabaseUrl(raw: string | undefined): string {
  if (!raw) {
    if (isProduction) throw new Error("DATABASE_URL is not set: the server needs a PostgreSQL database");
    return DEV_DATABASE_URL;
  }
  if (!/^postgres(ql)?:\/\//.test(raw)) throw new Error("Invalid DATABASE_URL: expected postgres://…");
  return raw;
}

// In development, a fixed secret so sign-ins survive restarts. Production must set its own.
const DEV_JWT_SECRET = "together-dev-jwt-secret-do-not-use-in-production";

function parseJwtSecret(raw: string | undefined): string {
  if (!raw) {
    if (isProduction) throw new Error("JWT_SECRET is not set: generate one with `openssl rand -base64 48`");
    return DEV_JWT_SECRET;
  }
  if (raw.length < 32) throw new Error("JWT_SECRET is too short: use at least 32 random characters");
  return raw;
}

// --- Media server (mediasoup). Browsers send their media to this machine, so it must be reachable at
// the address it announces. In development that is 127.0.0.1 (browsers on this machine only).

/** The address browsers are told to send media to: an IP address or a host name. */
const announcedAddress = process.env.MEDIASOUP_ANNOUNCED_ADDRESS?.trim() ?? "";
if (isProduction && !announcedAddress) {
  throw new Error(
    "MEDIASOUP_ANNOUNCED_ADDRESS is not set: browsers need this server's public IP address (or host name) to send media to",
  );
}

function parseListenIp(raw: string | undefined): string {
  // With an announced address, listen on every interface (it is usually not this machine's own
  // address, e.g. behind NAT or in a container); without one, only browsers on this machine connect.
  if (!raw) return announcedAddress ? "0.0.0.0" : "127.0.0.1";
  if (!isIP(raw)) throw new Error(`Invalid MEDIASOUP_LISTEN_IP "${raw}": expected an IP address`);
  return raw;
}

const mediaWorkers = parseCount("MEDIASOUP_WORKERS", isProduction ? availableParallelism() : 1, 1);
const mediaPort = parsePort(process.env.MEDIASOUP_PORT, 40000, "MEDIASOUP_PORT");
if (mediaPort + mediaWorkers - 1 > 65535) {
  throw new Error(`MEDIASOUP_PORT ${mediaPort} leaves no room for ${mediaWorkers} workers (one port each)`);
}

const corsOrigin = parseOrigins(process.env.CORS_ORIGIN);
// Sign-in uses a cookie, so production must name the web app's origin rather than allow every site.
if (isProduction && corsOrigin === "*") {
  throw new Error('CORS_ORIGIN must list the web app\'s origin in production (e.g. "https://meet.example.com")');
}

export const config = {
  port: parsePort(process.env.PORT, 5000),
  corsOrigin,
  databaseUrl: parseDatabaseUrl(process.env.DATABASE_URL),
  auth: {
    jwtSecret: parseJwtSecret(process.env.JWT_SECRET),
    /** Access tokens are short-lived; the web app renews them with the refresh cookie. */
    accessTokenTtlSeconds: parseSeconds("ACCESS_TOKEN_TTL", 15 * 60, 60),
    /** How long a sign-in lasts without being used. Each refresh starts the period again. */
    refreshTokenTtlSeconds: parseSeconds("REFRESH_TOKEN_TTL", 30 * 24 * 60 * 60, 60),
    /** Secure cookies need HTTPS; browsers accept them on http://localhost too, but not on a LAN address. */
    secureCookies: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === "true" : isProduction,
    /** Failed logins allowed per email address and network address in 15 minutes. */
    loginAttemptsPer15Min: parseCount("LOGIN_ATTEMPTS_PER_15_MIN", 10, 1),
    /** New accounts allowed per network address per hour. */
    signupsPerHour: parseCount("SIGNUPS_PER_HOUR", 20, 1),
  },
  meetings: {
    /**
     * How long a join token can be used to enter a meeting. It is only needed to get in (and to get
     * back in after a dropped connection, which fetches a fresh one), so it can be short.
     */
    joinTokenTtlSeconds: parseSeconds("JOIN_TOKEN_TTL", 5 * 60, 10),
    /** New meetings allowed per network address per hour. */
    createdPerHour: parseCount("MEETINGS_PER_HOUR", 60, 1),
    /** Lookups of codes that are not a meeting, per network address per 15 minutes: stops code guessing. */
    unknownLookupsPer15Min: parseCount("UNKNOWN_MEETING_LOOKUPS_PER_15_MIN", 30, 1),
  },
  /**
   * Behind a reverse proxy (nginx, a load balancer), how many proxy hops to trust for the client's
   * address in X-Forwarded-For. 0 (default) uses the connection's address. Rate limits depend on it.
   */
  trustProxy: parseCount("TRUST_PROXY_HOPS", 0, 0),
  /**
   * New signaling connections allowed from one network address per minute. Each open page makes one,
   * and another after each network drop; people behind one office or school address share it.
   */
  maxConnectionsPerMinute: parseCount("MAX_CONNECTIONS_PER_MINUTE", 60, 1),
  /**
   * How long someone whose connection dropped keeps their place in a room. If they reconnect in
   * time, the other person is never told they left; otherwise they are told "lost their connection".
   */
  reconnectGraceMs: parseSeconds("RECONNECT_GRACE_SECONDS", 15, 1) * 1000,
  /**
   * The most people in one meeting, counting anyone whose place is kept while they reconnect. Each
   * person receives everyone else's video at full quality (until simulcast, roadmap 3.3), so each
   * browser's download and decoding limit this, not the server.
   */
  maxRoomSize: parseCount("MAX_ROOM_SIZE", 10, 2),
  /**
   * The most people in meetings on this server at once, across every room, counting anyone whose place
   * is kept while they reconnect (people in waiting rooms get no media and are not counted). Set it
   * from what the server can carry: each person sends at most maxIncomingBitrate (1.5 Mbit/s) and,
   * until simulcast, receives everyone else's video, so a full room of n costs about n × 1.5 Mbit/s in
   * and n × (n − 1) × 1.5 Mbit/s out. The default, 50, is five full rooms of 10: about 75 in and 675
   * out, which leaves headroom on a 1 Gbit/s link.
   */
  maxServerUsers: parseCount("MAX_SERVER_USERS", 50, 2),
  media: {
    /**
     * mediasoup worker processes; each uses at most one CPU core, and rooms are spread across them.
     * One in development; one per core in production.
     */
    workers: mediaWorkers,
    listenIp: parseListenIp(process.env.MEDIASOUP_LISTEN_IP),
    /** Undefined: browsers are told the listen address itself. */
    announcedAddress: announcedAddress || undefined,
    /** Worker n takes this port + n, for both UDP and TCP: open that range in the firewall. */
    port: mediaPort,
    /** The most each person may send, in bits per second (audio and video together). */
    maxIncomingBitrate: parseCount("MEDIASOUP_MAX_INCOMING_BITRATE", 1_500_000, 100_000),
  },
  ice: {
    stunUrls: parseUrls("STUN_URLS", /^stuns?:/, ["stun:stun.l.google.com:19302"]),
    turnUrls,
    turnSecret,
    /** How long issued TURN credentials stay valid. They are checked again while a call is relayed. */
    turnCredentialTtlSeconds: parseSeconds("TURN_CREDENTIAL_TTL", 12 * 60 * 60, 60),
    transportPolicy: parsePolicy(process.env.ICE_TRANSPORT_POLICY),
  },
} as const;
