import { createServer } from "node:http";
import cors from "cors";
import express from "express";
import { Server } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents } from "@together/shared";

import { config } from "./config.js";
import { registerRoomHandlers, type SocketData } from "./rooms.js";

const app = express();
app.use(cors({ origin: config.corsOrigin }));

app.get("/", (_req, res) => {
  res.send("Running");
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok", uptime: process.uptime() });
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
});
