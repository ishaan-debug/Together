# Together — Plan of Action

A lightweight, self-hosted alternative to Google Meet or Zoom, grown out of the original 1:1 WebRTC app.

## How this plan is executed

- Work happens on the `production-new` branch.
- **One task at a time.** Each task is implemented, explained, and verified, then work pauses for approval before the next task.
- Each task is one commit. Tick the box here when it lands.

## Target architecture

| Component | Technology | Purpose |
|---|---|---|
| Frontend | React, TypeScript, Next.js (Node server) | Meeting UI; server routing gives clean meeting links (`/room/abc-defg-hij`) |
| Signaling | Node.js, Socket.IO, TypeScript | Room events, SDP and ICE exchange |
| Media server | mediasoup | SFU for multi-party video |
| NAT traversal | STUN, coturn | Connectivity across networks |
| Database | PostgreSQL | Users, meetings, permissions |
| Cache / presence | Redis | Room state, presence, cross-instance events |
| Storage | S3-compatible (MinIO locally) | Recordings, attachments |
| Deployment | Docker, GitHub Actions | Reproducible builds and deploys |

### Why an SFU instead of peer-to-peer

- **P2P mesh:** each participant sends their video to every other participant. Upload bandwidth and connection count grow with the square of the room size, which is impractical beyond about 4 people.
- **SFU (Selective Forwarding Unit):** each participant uploads one stream to the server, which forwards it to everyone else. This makes rooms of 5–20 people possible.

Signaling stays separate from media transport so the 1:1 P2P path can be replaced by the SFU without rewriting room logic.

mediasoup must run on a server with a public IP and open UDP ports, so the backend is self-hosted. Hosted signaling (PeerJS, Firebase) and free hosts that sleep when idle are ruled out.

### Changes from the original plan

1. **PostgreSQL moved from Phase 3 to Phase 1.** Authentication needs somewhere to store users.
2. **TURN moved from Phase 2 to Phase 1.** Without it, even 1:1 calls fail across mobile networks and strict NATs.
3. **Phase 0 added.** Repo layout, Docker Compose, and CI are in place before feature work.
4. **Next.js runs as a server, not a static export** (decided in 1.3). A static export can only serve rooms through `?id=` links or host rewrite rules, and `next dev` rejects unknown room codes. The backend is self-hosted anyway, so the web server runs next to signaling. An Android app (Capacitor) would load the live site rather than bundled pages; a calling app needs the network regardless.

## Repository layout

| Path | Contents |
|---|---|
| `apps/signaling` | Signaling server, which also runs the mediasoup media server |
| `apps/web` | Next.js client |
| `packages/shared` | Types shared by client and server, starting with the Socket.IO event contract |

---

## Phase 0 — Foundation

- [x] **0.1 Monorepo restructure.** npm workspaces with `apps/signaling`, `packages/shared` and a single lockfile; the old client moves to `legacy/client`. *Why:* one install command, and a typed contract between client and server.
- [x] **0.2 Signaling server in TypeScript.** Typed events from `@together/shared`, environment-based config, health check endpoint. Same behaviour as before. *Why:* a typed base for everything that follows.
- [x] **0.3 Next.js web app.** Scaffold `apps/web` in TypeScript with static export and port the existing pages (home, call); then delete `legacy/client`. *Why:* the old react-scripts 4 client cannot build on Node 17+. Also fixed #7 early, because Next.js's async navigation made that race fail on every call.
- [x] **0.4 Docker Compose for development.** Postgres, Redis and coturn. *Why:* the whole backend runs locally with one command.
- [x] **0.5 Tooling and CI.** ESLint, Prettier, type checking, and a GitHub Actions pipeline. *Why:* every push is checked from the start.

## Phase 1 — Production-quality 1:1 calling

- [x] **1.1 `useLocalMedia` hook.** Request the camera once; handle denied permission and non-HTTPS pages; stop tracks on leave. *Fixes audit #6, #8, #10, #13.*
- [x] **1.2 Native `RTCPeerConnection` wrapper.** Replaces simple-peer, with proper error handling. *Fixes #9, #14 and drops simple-peer (#7 was fixed in 0.3).*
- [x] **1.3 Rooms and invite links.** `/room/abc-defg-hij` instead of socket IDs; join and leave are safe to repeat; invalid codes return a 404. *Fixes #16, #17, #18.* The web app moved from static export to a Next.js server for these links (see change 4 above). Replacing the ringing flow with rooms also removed the global hang-up broadcast (#11) and the decline button (#12); leave events now go only to the room.
- [x] **1.4 Call lifecycle.** "Other person left" is sent only to the room, with a reason ("left" or "lost their connection") that the page shows. Hanging up shows a "You left the meeting" screen with Rejoin, instead of reloading the start page. *#11 and #12 were resolved by 1.3.*
- [x] **1.5 STUN/TURN configuration.** ICE servers come from config, with local coturn in development. *Fixes #15.* The signaling server sends STUN/TURN settings with each join, with per-connection TURN credentials that expire. Calls that cannot connect now end after 20 seconds with a clear message instead of waiting forever.
- [x] **1.6 Device controls.** Mute, camera on/off, and choice of camera, microphone and speaker. Devices switch inside the live call without reconnecting; choices are remembered by device name (browsers can change device IDs); an unplugged device falls back to another. The other person is not yet told that you muted; that comes with presence in Phase 2.
- [x] **1.7 Reconnection.** Rejoin after a socket drop, ICE restart on failure, recovery after a browser refresh. The server identifies people by a participant ID with a private resume token, and keeps their place for 15 seconds after their connection drops, so a short drop is invisible to the other person. A broken media path is repaired in place with ICE restarts for up to 30 seconds before the call ends. Closing the tab tells the other person at once.
- [x] **1.8 PostgreSQL schema and migrations.** Users and meetings. Drizzle ORM with versioned SQL migrations in `apps/signaling/drizzle` (`npm run db:migrate`, safe to repeat and to run concurrently). The database enforces unique emails regardless of case and the meeting-code format; meetings may have no creator (guests), and keep existing if their creator's account is deleted. The signaling server refuses to start without a reachable, fully migrated database, and `/health` reports it. CI migrates an empty PostgreSQL and fails if the schema changed without a migration. Meetings are not saved yet: that comes with accounts (1.9) and join tokens (1.10); refresh-token tables arrive with 1.9.
- [x] **1.9 Authentication.** Sign-up and login with JWT access tokens and refresh-token rotation. Passwords hashed with scrypt; a 15-minute access token held in memory; a single-use refresh token in an httpOnly, SameSite=Strict cookie, stored only as a hash, with reuse detection that ends the whole sign-in. Failed logins and sign-ups are rate-limited; tabs take turns refreshing and follow each other's sign-in and sign-out. Accounts are optional: guests can still start and join meetings, and a signed-in person's name is shown in the call. Email verification and password reset wait for an email service.
- [x] **1.10 Room-scoped join tokens.** Meetings are saved to the database (with their creator when signed in), and the server picks their codes. Entering a meeting needs a join token from `POST /meetings/:code/join`: a 5-minute JWT for that one room, with its own audience, carrying the name the others see (the account's, or "Guest"). The signaling server checks it on every join and rejoin; every other event acts only inside the room the token admitted the connection to. Codes that are not meetings are reported on the start page and the meeting page, and looking them up is rate-limited so codes cannot be guessed. Events from one connection are handled in order, so a leave right after a join cannot leave anyone behind.

## Phase 2 — Multi-user collaboration

- [x] **2.1 Server-side room state.** Presence and a participant list. The server keeps each participant's name, whether they are a guest, their microphone and camera state, and whether they are connected or reconnecting; the room is told of every change (`participantUpdated`). In a call you see when the other person mutes, turns their camera off or is reconnecting (finishing what 1.6 left for later), and **People** lists everyone. Still in memory on one server; Redis comes in 3.1.
- [x] **2.2 mediasoup on the server.** Workers, one router per room, transports. The signaling server starts mediasoup workers (one per core in production, one in development); each listens on a single port for UDP and TCP through a WebRtcServer, so the firewall needs one port per worker. Each meeting gets a router when the first person joins, on the next worker in turn, closed when the last one leaves. Each person has a send and a receive transport, a producer for their microphone and camera, and a consumer for each of the others'. Every media request acts only on the person's own transports and can only receive what someone in the same meeting sends; asking again replaces, so nothing piles up. Media survives a dropped signaling connection within the grace period. The server refuses to start in production without `MEDIASOUP_ANNOUNCED_ADDRESS`, and stops if a worker dies, so the process manager restarts it.
- [x] **2.3 mediasoup-client in the browser.** Send and receive through the SFU, replacing the P2P path. `lib/mediaSession.ts` replaces `lib/peer.ts` and the `signal` relay: the page loads the room's capabilities, makes its two transports, sends its tracks and receives everyone else's, one stream per person. Device switches replace the track being sent; mute and camera-off stay as they were. Broken transports are repaired with server-made ICE restarts (the same timings as 1.7), TURN still works as a route to the server, and after a server restart the page sets its media up again by itself.
- [x] **2.4 Video grid.** Layout for any number of participants, with active-speaker highlighting. A tile per person (the others first, you last) with their name, muted icon, camera-off cover and "reconnecting…"; tiles keep 16:9 and the layout picks the column count that gives the largest tiles, from a 2 × 2 grid on a laptop to a single column on a phone. Alone, the invite link takes the others' place. The media server's active-speaker observer (one per room) says who is talking; the room is told when it changes (`activeSpeaker`) and that tile gets a green border for everyone. Meetings hold up to `MAX_ROOM_SIZE` people (default 10, a server setting); a full meeting says how many it holds. Departures show as "Alice left" for a few seconds. Paging and speaker-only layouts are left until they are needed.
- [x] **2.5 Real-time chat.** Messages to everyone in the meeting, from a **Chat** panel in the control bar. The server sets each message's ID, time, sender and name; only the text comes from the browser, cleaned by one shared rule (`cleanChatText`: control and direction-override characters removed, at most 1,000 characters). Messages go to the whole room, the sender included, so everyone sees the same order. The room keeps its last 200 messages in memory while the meeting is open, so people who join late or reload see the conversation; they are gone when the last person leaves. Each person can send 5 messages per 5 seconds. In the page: an unread count on the Chat button, a preview of new messages while the panel is closed, Enter to send and Shift+Enter for a new line, clickable http(s) links and no other formatting, the unsent draft kept while the panel is closed, and a refused message returned to the box with the reason. Private messages are left out for now; saving chat after the meeting comes with 3.5.
- [x] **2.6 Reactions and hand raising.** One **Reactions** button in the control bar opens six reactions (👍 ❤️ 😂 😮 👏 🎉) and Raise hand / Lower hand; one button keeps the bar to seven buttons, which fit across a phone. A reaction rises over the sender's tile for everyone for four seconds (fading in place with reduced motion) and is read out to screen readers; the server passes on only those six, from the sender it knows, at most 10 per 5 seconds per person, and keeps none. A raised hand is part of presence (`Participant.hand`, the time it went up by the server's clock): the others see it on the tile, in People (raised hands first, in the order they went up), and as "Alice raised their hand"; it stays up through a reconnect and goes when you leave. While your hand is up the Reactions button shows it. You lower your own hand; hosts and moderators can too since 2.7. The notices over the call now stack instead of overlapping.
- [x] **2.7 Roles.** Host, moderator and participant (`Participant.role`), shown on tiles and in People. The meeting's creator (a `creator` claim the server signs into the join token from `meetings.created_by`) is host whenever present, taking it back on joining unless a host chose someone else; in a guest-started meeting the first person in is host. A reconnecting host keeps the role; when the host leaves it passes to the creator's account, else a moderator, else whoever has been there longest. Moderators mute, lower hands and remove participants; the host can do that to anyone and also makes moderators, hands over host (becoming moderator) and locks the meeting. Mute is enforced by the server, which passes on a microphone only while its owner has it on; only they can turn it back on, and a rejoin doesn't undo it. A removed account can't rejoin while the meeting is open; guests can't be recognised, so locking is what keeps them out (documented). A locked meeting refuses newcomers except reconnecting members and the creator. Roles, lock and removals live in memory with the room; co-hosts assigned in advance belong with 3.5.
- [ ] **2.8 Waiting room with host approval.**
- [ ] **2.9 Room lifecycle.** Remove stale participants, shut down empty rooms, enforce room size limits.
- [ ] **2.10 Rate limiting and input validation** on every signaling event.

## Phase 3 — Platform capabilities

- [ ] **3.1 Redis-backed presence** and the Socket.IO Redis adapter, so more than one signaling server can run.
- [ ] **3.2 Screen sharing.**
- [ ] **3.3 Adaptive quality.** Simulcast (several quality layers per video), audio-only fallback, network-quality indicator.
- [ ] **3.4 Background blur.**
- [ ] **3.5 Scheduling, recurring rooms and meeting history.** Includes saving chat in PostgreSQL so it outlives the meeting (decided in 2.5), with rules for how long it is kept and who may read it afterwards.
- [ ] **3.6 Notifications and calendar integration.** `.ics` export first, then Google Calendar.
- [ ] **3.7 File sharing and meeting notes.** S3-compatible storage with signed URLs.
- [ ] **3.8 Recording.** mediasoup → FFmpeg → S3, with retention rules.
- [ ] **3.9 Transcription.**
- [ ] **3.10 Meeting analytics.**

## Phase 4 — Production engineering

- [ ] **4.1 Structured logging** with request IDs.
- [ ] **4.2 Client WebRTC stats.** Packet loss, jitter, round-trip time and bitrate from `getStats()`.
- [ ] **4.3 Prometheus and Grafana dashboards.**
- [ ] **4.4 Unit tests** for signaling state.
- [ ] **4.5 Integration tests** for the room lifecycle.
- [ ] **4.6 Browser end-to-end tests** with Playwright and fake camera/microphone devices.
- [ ] **4.7 Load tests** with simulated participants; document the bottlenecks found.
- [ ] **4.8 Graceful shutdown** that lets active sessions finish.
- [ ] **4.9 Production deployment.** Docker images for the web server (`next start`) and signaling, HTTPS and secure WebSockets.
- [ ] **4.10 Documentation.** Architecture decision records, architecture overview, README.

---

## Appendix — Audit issues in the original app

Referenced as *#n* above. Found during the initial review of the `master` branch.

| # | Issue |
|---|---|
| 1 | Backend URL pointed at a Heroku app that no longer exists |
| 2 | Client install failed: `postcss-cli@8` conflicts with `postcss@7` |
| 3 | Lockfile out of date; both `yarn.lock` and `package-lock.json` present |
| 4 | react-scripts 4 fails on Node 17+ (`ERR_OSSL_EVP_UNSUPPORTED`) |
| 5 | Production build failed on an unused import |
| 6 | Camera requested twice; preview and sent stream differ; possible null crash |
| 7 | Remote stream written to a `<video>` that may not be mounted yet |
| 8 | Calling before camera permission resolves gives a one-way call |
| 9 | No peer `error` handler, so errors crash the page |
| 10 | No handling for denied permission or non-HTTPS pages |
| 11 | Hang-up broadcast to every user and ignored by the client |
| 12 | Declining a call never tells the caller |
| 13 | Leaving can crash and never stops camera tracks |
| 14 | `callAccepted` listener added again on every call |
| 15 | No TURN server |
| 16 | Meeting code is the socket ID, which changes on reconnect or refresh |
| 17 | Deep links 404 on static hosts |
| 18 | Calling an invalid code gives no feedback |

Issues 1–5 are resolved by Phase 0 (the new backend, workspaces and the Next.js client). Issue 17 is fixed by running Next.js as a server (1.3). Issues 11 and 12 went away with the ringing flow in 1.3.
