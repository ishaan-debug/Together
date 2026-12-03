import { createServer } from "node:http";
import cors from "cors";
import express from "express";
import { Server } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents } from "@together/shared";

import { config } from "./config.js";
import { checkDatabase, databaseIsUp, DatabaseNotReadyError, describeUrl, pool } from "./db/index.js";
import { registerRoomHandlers, type SocketData } from "./rooms.js";

// Refuse to start without a usable database, with a message that says what to do.
try {
  await checkDatabase();
} catch (error) {
  if (!(error instanceof DatabaseNotReadyError)) throw error;
  console.error(error.message);
  await pool.end();
  process.exit(1);
}

const app = express();
app.use(cors({ origin: config.corsOrigin }));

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

const server = createServer(app);

const io = new Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>(server, {
  cors: { origin: config.corsOrigin, methods: ["GET", "POST"] },
});

io.on("connection", (socket) => {
  registerRoomHandlers(io, socket);
});

server.listen(config.port, () => {
  console.log(`Signaling server listening on port ${config.port}`);
  console.log(`Database: ${describeUrl(config.databaseUrl)}`);
  const { stunUrls, turnUrls, transportPolicy } = config.ice;
  console.log(`ICE: ${stunUrls.length} STUN, ${turnUrls.length} TURN URL(s), policy "${transportPolicy}"`);
});
