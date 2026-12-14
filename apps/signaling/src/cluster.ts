// Several signaling servers (roadmap 3.1): which one holds each meeting.
//
// Everyone in a meeting must be on the same server: its media router, and everything rooms.ts keeps
// about the meeting, live in that server's memory. So each meeting is pinned to one server, in Redis:
//
//   server:<id>     this server's public URL, how many people it holds, and its limit. Renewed every
//                   HEARTBEAT_MS; it expires when the server stops, so a stopped server is soon forgotten.
//   servers         every server ID seen; ones whose server:<id> has expired are pruned when read.
//   meeting:<code>  the ID of the server holding the meeting. Renewed by that server while anyone is in
//                   the meeting or waiting to get in; otherwise it expires after MEETING_TTL_MS.
//
// POST /meetings/:code/join names the server to connect to (serverFor): the meeting's server, or for a
// meeting nobody holds, the least loaded one, which is then reserved for it. When someone joins, the
// server checks it really holds the meeting (holdMeeting); if another does, the page is told "moved" and
// asks again. When the last person leaves, the server lets the meeting go (releaseMeeting).
//
// If Redis cannot be reached while running, each server carries on alone: it holds the meetings people
// bring to it and names itself for every join. With one server that is exactly right; with several, a
// meeting could be split until Redis is back.

import { createClient } from "redis";
import type { RoomId } from "@together/shared";

import { config } from "./config.js";

/** How often this server says it is alive, and renews the meetings it holds. */
const HEARTBEAT_MS = 5_000;
/** A server not heard from for this long is taken to have stopped. */
const SERVER_TTL_MS = 15_000;
/** How long a meeting stays reserved for a server without anyone in it there. */
const MEETING_TTL_MS = 30_000;

const SERVERS = "servers";
const serverKey = (id: string) => `server:${id}`;
const meetingKey = (code: RoomId) => `meeting:${code}`;

/** What this server holds now (from rooms.ts). */
export type ServerLoad = { users: number; meetings: RoomId[] };

/** A running server, as it describes itself in Redis. */
type ServerInfo = { url: string; users: number; max: number };

/** The server a browser should connect to for a meeting. */
export type ServerChoice = { id: string; url: string };

const self: ServerChoice = { id: config.cluster.serverId, url: config.cluster.publicUrl };

// Claims a meeting for a server if nobody holds it or that server already does (renewing it), and
// returns whoever holds it afterwards. ARGV: server ID, milliseconds to keep it.
const CLAIM = `
local owner = redis.call('GET', KEYS[1])
if not owner or owner == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return ARGV[1]
end
return owner`;

// Hands a meeting from a server that stopped to another, unless it changed hands meanwhile.
// ARGV: the stopped server's ID, the new server's ID, milliseconds to keep it.
const TAKE_OVER = `
local owner = redis.call('GET', KEYS[1])
if not owner or owner == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
  return ARGV[2]
end
return owner`;

// Lets a meeting go, if this server still holds it. ARGV: server ID.
const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;

// Commands fail at once while Redis is unreachable, rather than queueing until it is back.
const redis = createClient({ url: config.cluster.redisUrl, disableOfflineQueue: true });

let up = false;
redis.on("ready", () => {
  if (!up) console.log("Redis: connected");
  up = true;
});
redis.on("error", (error: unknown) => {
  // The client keeps reconnecting on its own; say so once, not on every attempt.
  if (up) console.warn("Redis: connection lost, carrying on alone until it is back:", describe(error));
  up = false;
});

/** The Redis address without its password, for messages. */
export function describeUrl(raw: string): string {
  const url = new URL(raw);
  url.password = "";
  url.username = "";
  return url.toString();
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whether Redis can be reached now, for /health. */
export const clusterIsUp = () => up;

const claim = async (code: RoomId, id: string, ttlMs: number) =>
  String(await redis.eval(CLAIM, { keys: [meetingKey(code)], arguments: [id, String(ttlMs)] }));

/** The servers that are running now, by ID. Forgets the ones that have stopped. */
async function liveServers(): Promise<Map<string, ServerInfo>> {
  const ids = await redis.sMembers(SERVERS);
  const live = new Map<string, ServerInfo>();
  if (ids.length === 0) return live;
  const infos = await redis.mGet(ids.map(serverKey));
  const stopped: string[] = [];
  ids.forEach((id, i) => {
    const raw = infos[i];
    if (raw) live.set(id, JSON.parse(raw) as ServerInfo);
    else stopped.push(id);
  });
  if (stopped.length > 0) await redis.sRem(SERVERS, stopped);
  return live;
}

/** The least loaded server with room for one more, or else the least loaded (its join is then refused). */
function leastLoaded(live: Map<string, ServerInfo>): ServerChoice {
  const servers = [...live].map(([id, info]) => ({ id, ...info }));
  const open = servers.filter((s) => s.users < s.max);
  const best = (open.length > 0 ? open : servers).sort((a, b) => a.users / a.max - b.users / b.max)[0];
  return best ? { id: best.id, url: best.url } : self;
}

/** Says this server is alive, and renews the meetings it holds. */
async function heartbeat(load: () => ServerLoad) {
  const { users, meetings } = load();
  const info: ServerInfo = { url: self.url, users, max: config.maxServerUsers };
  await redis
    .multi()
    .set(serverKey(self.id), JSON.stringify(info), { expiration: { type: "PX", value: SERVER_TTL_MS } })
    .sAdd(SERVERS, self.id)
    .exec();
  for (const code of meetings) {
    const owner = await claim(code, self.id, MEETING_TTL_MS);
    // Only if this server was taken for stopped (say, cut off from Redis) and the meeting moved on.
    if (owner !== self.id) console.warn(`Meeting ${code} is held here and by ${owner}; new joins go there`);
  }
}

/**
 * Connects to Redis and starts the heartbeat. Throws if Redis cannot be reached at startup, so a
 * misconfigured server does not start alone without anyone noticing.
 */
export async function startCluster(load: () => ServerLoad) {
  // The client would keep trying forever; at startup, give up after a few seconds.
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer from ${describeUrl(config.cluster.redisUrl)}`)), 5_000);
  });
  try {
    await Promise.race([redis.connect(), timeout]);
  } finally {
    clearTimeout(timer);
  }
  await heartbeat(load);
  setInterval(() => {
    if (up) heartbeat(load).catch((error: unknown) => console.warn("Redis heartbeat failed:", describe(error)));
  }, HEARTBEAT_MS).unref();
}

/** Closes the connection to Redis (at shutdown, or after a failed start). */
export async function stopCluster() {
  if (redis.isOpen) await redis.close();
}

/**
 * The server to connect to for a meeting: the one holding it if that one is running, else the least
 * loaded, which is reserved for the meeting. Without Redis, this server.
 */
export async function serverFor(code: RoomId): Promise<ServerChoice> {
  if (!up) return self;
  try {
    const live = await liveServers();
    const owner = await redis.get(meetingKey(code));
    const holder = owner ? live.get(owner) : undefined;
    if (owner && holder) return { id: owner, url: holder.url };
    const choice = leastLoaded(live);
    const winner = owner
      ? String(
          await redis.eval(TAKE_OVER, {
            keys: [meetingKey(code)],
            arguments: [owner, choice.id, String(MEETING_TTL_MS)],
          }),
        )
      : await claim(code, choice.id, MEETING_TTL_MS);
    // Another request chose first: send everyone to the same place.
    const chosen = live.get(winner);
    return chosen ? { id: winner, url: chosen.url } : choice;
  } catch (error) {
    console.warn(`Redis: could not choose a server for ${code}, using this one:`, describe(error));
    return self;
  }
}

/**
 * Makes sure this server holds a meeting before someone joins it here: claims it if nobody does, or if
 * its server has stopped. False if another running server holds it. Without Redis, true.
 */
export async function holdMeeting(code: RoomId): Promise<boolean> {
  if (!up) return true;
  try {
    const owner = await claim(code, self.id, MEETING_TTL_MS);
    if (owner === self.id) return true;
    if ((await redis.exists(serverKey(owner))) === 1) return false;
    const winner = await redis.eval(TAKE_OVER, {
      keys: [meetingKey(code)],
      arguments: [owner, self.id, String(MEETING_TTL_MS)],
    });
    return winner === self.id;
  } catch (error) {
    console.warn(`Redis: could not check who holds ${code}, holding it here:`, describe(error));
    return true;
  }
}

/** Lets a meeting go once nobody is in it here, so its next join can go to any server. */
export function releaseMeeting(code: RoomId) {
  if (!up) return;
  redis
    .eval(RELEASE, { keys: [meetingKey(code)], arguments: [self.id] })
    .catch((error: unknown) => console.warn(`Redis: could not let go of ${code}:`, describe(error)));
}
