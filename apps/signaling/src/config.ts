// Runtime configuration, read once from environment variables at startup.

import { availableParallelism, hostname, tmpdir } from "node:os";
import { join } from "node:path";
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

// --- Several signaling servers (cluster.ts). In development, the Redis from compose.yaml and one server.

const DEV_REDIS_URL = "redis://localhost:6379";

function parseRedisUrl(raw: string | undefined): string {
  if (!raw) {
    if (isProduction)
      throw new Error("REDIS_URL is not set: the server needs Redis to know which server holds each meeting");
    return DEV_REDIS_URL;
  }
  if (!/^rediss?:\/\//.test(raw)) throw new Error("Invalid REDIS_URL: expected redis://… or rediss://…");
  return raw;
}

const port = parsePort(process.env.PORT, 5000);

// SeaweedFS from compose.yaml, with its development keys (services/seaweedfs-s3.json).
const DEV_STORAGE = {
  endpoint: "http://localhost:8333",
  bucket: "together-dev",
  accessKeyId: "together",
  secretAccessKey: "together-dev-storage",
};

function parseHttpUrl(name: string, raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid ${name} "${raw}": expected http(s)://…`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error(`Invalid ${name} "${raw}": expected http(s)://…`);
  return url.toString().replace(/\/$/, "");
}

/**
 * S3-compatible storage for files shared in meetings (roadmap 3.7). Optional: without S3_BUCKET in
 * production, file sharing is off and everything else works. In development it is SeaweedFS from
 * compose.yaml. S3_ENDPOINT is left out for AWS S3 itself.
 */
function parseStorage() {
  const bucket = process.env.S3_BUCKET?.trim() || (isProduction ? "" : DEV_STORAGE.bucket);
  if (!bucket) return null;
  const endpointRaw = process.env.S3_ENDPOINT?.trim() || (isProduction ? "" : DEV_STORAGE.endpoint);
  const endpoint = endpointRaw ? parseHttpUrl("S3_ENDPOINT", endpointRaw) : null;
  const accessKeyId = process.env.S3_ACCESS_KEY_ID || (isProduction ? "" : DEV_STORAGE.accessKeyId);
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY || (isProduction ? "" : DEV_STORAGE.secretAccessKey);
  if (!accessKeyId || !secretAccessKey)
    throw new Error("S3_BUCKET is set but S3_ACCESS_KEY_ID or S3_SECRET_ACCESS_KEY is not");
  const publicRaw = process.env.S3_PUBLIC_ENDPOINT?.trim();
  return {
    bucket,
    region: process.env.S3_REGION?.trim() || "us-east-1",
    /** Where this server reaches the storage; null for AWS S3. */
    endpoint,
    /**
     * Where browsers reach it, if not the same (e.g. the server uses http://minio:9000 inside Docker
     * and browsers https://files.example.com). Upload forms and download links point here.
     */
    publicEndpoint: publicRaw ? parseHttpUrl("S3_PUBLIC_ENDPOINT", publicRaw) : endpoint,
    accessKeyId,
    secretAccessKey,
    /** Bucket in the path (http://host/bucket/key), which local S3 servers need; AWS works either way. */
    forcePathStyle: (process.env.S3_FORCE_PATH_STYLE ?? "true") !== "false",
  };
}

/** Where browsers reach this server's Socket.IO, told to them with each join ticket. */
function parsePublicUrl(raw: string | undefined): string {
  if (!raw) {
    if (isProduction)
      throw new Error(
        "SIGNALING_PUBLIC_URL is not set: browsers need this server's own address (e.g. https://signal-1.example.com)",
      );
    return `http://localhost:${port}`;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid SIGNALING_PUBLIC_URL "${raw}": expected http(s)://…`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error(`Invalid SIGNALING_PUBLIC_URL "${raw}": expected http(s)://…`);
  return raw.replace(/\/$/, "");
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
  port,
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
    /**
     * Days a meeting's history (who attended, and its chat) is kept after it ends; older history is
     * deleted by the hourly clean-up. Archive the database's logs if you need records for longer.
     */
    historyRetentionDays: parseCount("HISTORY_RETENTION_DAYS", 90, 1),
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
   * person receives everyone else's camera, in the size their tiles need (simulcast), so each
   * browser's download and decoding limit this, not the server.
   */
  maxRoomSize: parseCount("MAX_ROOM_SIZE", 10, 2),
  /**
   * The most people in meetings on this server at once, across every room, counting anyone whose place
   * is kept while they reconnect (people in waiting rooms get no media and are not counted). Set it
   * from what the server can carry: each person sends at most maxIncomingBitrate (1.5 Mbit/s; their
   * camera in three sizes is about 1.3) and receives everyone else's camera in one size, at most about
   * 1 Mbit/s each (the largest, for big tiles) and about 0.35 for the smaller tiles of a full grid. So a
   * room of n costs about n × 1.5 Mbit/s in and at most n × (n − 1) × 1 Mbit/s out. The default, 50, is
   * five full rooms of 10: about 75 in and at most 450 out, which leaves headroom on a 1 Gbit/s link.
   */
  maxServerUsers: parseCount("MAX_SERVER_USERS", 50, 2),
  cluster: {
    redisUrl: parseRedisUrl(process.env.REDIS_URL),
    /** Unique among the servers sharing one Redis. Stable across restarts, so a restart takes its meetings back. */
    serverId: process.env.SERVER_ID?.trim() || `${hostname()}:${port}`,
    publicUrl: parsePublicUrl(process.env.SIGNALING_PUBLIC_URL),
  },
  storage: parseStorage(),
  files: {
    /** The largest file someone can share in a meeting, in bytes (FILE_MAX_MB, default 25). */
    maxBytes: parseCount("FILE_MAX_MB", 25, 1) * 1024 * 1024,
    /** Files one meeting session can hold; more are refused ("too-many"). */
    perSession: parseCount("FILES_PER_MEETING", 100, 1),
    /** How long an upload form and a download link work. */
    linkSeconds: 5 * 60,
  },
  recording: {
    /** The FFmpeg program (roadmap 3.8). Recording is off if it cannot be run at startup. */
    ffmpegPath: process.env.FFMPEG_PATH?.trim() || "ffmpeg",
    /**
     * Where each person's sound and video is written while a meeting is recorded, until it is made into
     * one video and uploaded. Needs room: up to about 0.7 GB an hour per person sending.
     */
    dir: process.env.RECORDING_DIR?.trim() || join(tmpdir(), "together-recordings"),
    /** Recordings are deleted this many days after they end. */
    retentionDays: parseCount("RECORDING_RETENTION_DAYS", 30, 1),
    /** A recording stops by itself after this long. */
    maxMinutes: parseCount("RECORDING_MAX_MINUTES", 240, 1),
  },
  transcription: {
    /**
     * whisper.cpp's whisper-cli program and a model file (roadmap 3.9). Recordings are transcribed only
     * when both are set and the program runs.
     */
    whisperPath: process.env.WHISPER_PATH?.trim() || null,
    model: process.env.WHISPER_MODEL?.trim() || null,
    /** A language code such as "en", or "auto" to detect it. English-only (.en) models need "en". */
    language: process.env.WHISPER_LANGUAGE?.trim() || "auto",
    threads: parseCount("WHISPER_THREADS", Math.min(4, availableParallelism()), 1),
  },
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
    /**
     * Added to that while someone shares their screen, for the share (picture and sound), in bits per
     * second. One person shares at a time, so a room of n costs up to this × (n − 1) more going out.
     */
    screenBitrate: parseCount("MEDIASOUP_SCREEN_BITRATE", 1_500_000, 100_000),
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
