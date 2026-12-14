import { createServer } from "node:http";
import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import { ipKeyGenerator } from "express-rate-limit";
import { Server, type Socket } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents } from "@together/shared";

import { authRouter } from "./auth/routes.js";
import { deleteExpiredSessions } from "./auth/sessions.js";
import { config } from "./config.js";
import { checkDatabase, databaseIsUp, DatabaseNotReadyError, describeUrl, pool } from "./db/index.js";
import { apiErrorHandler } from "./http.js";
import { describeMediaServer, startMediaServer } from "./media/sfu.js";
import { meetingsRouter } from "./meetings/routes.js";
import { allowConnection } from "./limits.js";
import { announceActiveSpeakers, registerRoomHandlers, type SocketData } from "./rooms.js";

// Refuse to start without a usable database, with a message that says what to do.
try {
  await checkDatabase();
} catch (error) {
  if (!(error instanceof DatabaseNotReadyError)) throw error;
  console.error(error.message);
  await pool.end();
  process.exit(1);
}

// The media server, before any browser can join a room. A port already in use stops the start.
try {
  await startMediaServer();
} catch (error) {
  console.error(
    `Could not start the media server (${describeMediaServer()}):`,
    error instanceof Error ? error.message : error,
  );
  await pool.end();
  process.exit(1);
}

const app = express();
app.disable("x-powered-by");
if (config.trustProxy > 0) app.set("trust proxy", config.trustProxy);
// Credentials (the sign-in cookie) are allowed only for the configured origins. "*" (development
// only; refused in production) reflects the caller's origin, since browsers reject "*" with cookies.
const corsOptions = { origin: config.corsOrigin === "*" ? true : config.corsOrigin, credentials: true };
app.use(cors(corsOptions));
app.use(cookieParser());

app.get("/", (_req, res) => {
  res.send("Running");
});

// 503 while the database is unreachable, so a load balancer or orchestrator can tell.
app.get("/health", async (_req, res) => {
  const database = (await databaseIsUp()) ? "ok" : "down";
  res.status(database === "ok" ? 200 : 503).json({
    status: database === "ok" ? "ok" : "degraded",
    database,
    uptime: process.uptime(),
  });
});

app.use("/auth", authRouter());
app.use("/meetings", meetingsRouter());
app.use(apiErrorHandler);

// Remove sign-ins that can no longer be used, at startup and then every hour.
const cleanUp = () =>
  deleteExpiredSessions().catch((error: unknown) => console.error("Removing expired sign-ins failed:", error));
void cleanUp();
setInterval(cleanUp, 60 * 60 * 1000).unref();

const server = createServer(app);

const MAX_MESSAGE_BYTES = 64 * 1024;

/**
 * The caller's address, worked out as Express does for HTTP with "trust proxy" set to
 * TRUST_PROXY_HOPS: that many hops of X-Forwarded-For, counted from the right, are believed.
 */
function clientAddress(handshake: Socket["handshake"]): string {
  const header = handshake.headers["x-forwarded-for"];
  const forwarded = (Array.isArray(header) ? header.join(",") : (header ?? ""))
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const chain = [handshake.address, ...forwarded.reverse()];
  return chain[Math.min(config.trustProxy, chain.length - 1)];
}

const io = new Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>(server, {
  cors: { ...corsOptions, methods: ["GET", "POST"] },
  // The largest thing a page sends is its media capabilities, a few KB (Socket.IO allows 1 MB).
  maxHttpBufferSize: MAX_MESSAGE_BYTES,
});

// Too many new connections from one address are refused; the page waits and tries again.
io.use((socket, next) => {
  if (allowConnection(ipKeyGenerator(clientAddress(socket.handshake)))) return next();
  next(new Error("too-many-connections"));
});

announceActiveSpeakers(io);
io.on("connection", (socket) => {
  registerRoomHandlers(io, socket);
});

server.listen(config.port, () => {
  console.log(`Signaling server listening on port ${config.port}`);
  console.log(`Database: ${describeUrl(config.databaseUrl)}`);
  const { stunUrls, turnUrls, transportPolicy } = config.ice;
  console.log(`ICE: ${stunUrls.length} STUN, ${turnUrls.length} TURN URL(s), policy "${transportPolicy}"`);
  console.log(`Media server: ${describeMediaServer()}`);
});
