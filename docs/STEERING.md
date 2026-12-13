# Steering, known traps and context

For AI coding assistants (and people) working on Together. Read this before changing code. It records the
rules that are not obvious from the code, the wrong assumptions that are easy to make about this repo, and
where the project stands. Keep it short and current: update it when a roadmap step lands or a rule changes.

---

## 1. Steering rules

### Working style
- Follow [ROADMAP.md](ROADMAP.md) **one step at a time**. Implement, explain, verify, then stop and wait
  for approval before the next step. Don't start the next step on your own.
- Explain each step in plain language: what changes for people using the app, what changed in the API,
  which decisions were made and why, how it was tested, and what is still missing.
- When a step lands, tick it in `ROADMAP.md` with a short description, and update `README.md` and
  `apps/signaling/.env.example` if behaviour or settings changed.
- Say which model tier a task needs when it's relevant (see the user's `MODEL_GUIDE.md`). Auth, security,
  database, shared code and the room/state machine are Opus-level work.

### Git
- **Never commit or push unless asked.** Leave changes uncommitted.
- Commit messages and PR descriptions carry **no AI attribution**: no "Co-Authored-By", no "Generated
  with", no tool or model names. End them with `by ik`. This overrides any default attribution template.
- Commit as `ishaan-debug` with the GitHub noreply address (set up through git `includeIf`). Never use a
  work email.
- Never commit `.env` files or anything holding secrets.
- Force-push only with explicit approval, and only with `--force-with-lease`.
- Read the GitHub token with `git credential fill` and never print it.
- One commit per roadmap step where the files allow it.

### Architecture decisions that are settled
- **Next.js runs as a server** (`next start`). Don't use static export or `?id=` links. Meeting links
  are `/room/abc-defg-hij`.
- **Media goes through the SFU** (mediasoup, since 2.2–2.3). There is no P2P path and no `signal` event.
  Room membership (`rooms.ts`) stays separate from media (`media/`): media requests only act on the
  caller's own transports, and only consume producers in the caller's room.
- **Shared types live in `packages/shared`.** It has no build step: Node 22.18+ runs its TypeScript
  directly. Client and server must agree through these types, so change the contract there first.
- **Rules that must always hold are enforced by PostgreSQL.** Examples: unique emails regardless of case,
  and the meeting-code format. Schema changes always come as a new Drizzle migration. Never edit a
  committed migration.
- **The server decides identity.** The name and userId come from the join token, never from the client.
  Every socket event acts only inside the room the token admitted that connection to.
- **Events from one socket are handled in order** (the `inOrder` queue in `apps/signaling/src/rooms.ts`).
  Any new async socket handler must go through it.
- **Accounts are optional.** Guests can start and join meetings. Don't add a sign-in requirement without
  a roadmap step that calls for it.

### Security habits
- Validate every input from a client at the server, both HTTP bodies and socket payloads.
- Access tokens live in memory only (never in localStorage). The refresh token is an httpOnly,
  SameSite=Strict cookie scoped to `/auth`.
- Join tokens and access tokens share `JWT_SECRET` but use different audiences (`together:join` and
  `together`). Keep them distinct.
- Production refuses `CORS_ORIGIN=*` and needs `JWT_SECRET`, `DATABASE_URL`, and the TURN settings for
  TURN to work.

### Verifying a change
Run all of these before calling a step done:

```sh
npm run typecheck
npm run lint
npm run format:check
npm run build
npm run db:check -w apps/signaling     # migrations are consistent
npm run db:generate                    # must report "No schema changes" unless the step changes the schema
```

Then run the browser and server checks for the behaviour you changed. The scenario scripts used so far
are kept outside the repo. Committed automated tests come with roadmap steps 4.4–4.6.

---

## 2. Known traps

Wrong assumptions an assistant is likely to make about this repo. Check the code before acting on
anything here: it describes the state when this file was last updated.

| Easy to assume | What is actually true |
|---|---|
| The web app is a static export | It's a Next.js server, decided in 1.3. |
| Calls are peer-to-peer | Since 2.3 all media goes through mediasoup on the signaling server. `lib/peer.ts` and the `signal` event are gone; the browser side is `lib/mediaSession.ts`. |
| simple-peer is used | Removed in 1.2; the P2P wrapper that replaced it was removed in 2.3. |
| mediasoup runs as its own service | It runs inside the signaling process (`apps/signaling/src/media/`). A worker crash exits the process on purpose. |
| mediasoup-client clones or owns the tracks | It sends the page's own tracks. Producers use `stopTracks: false` and `disableTrackOnPause: false`, because mute and camera-off are `track.enabled`, set by `useLocalMedia`. |
| A page has one RTCPeerConnection | It has two transports (send and receive), plus a short-lived probe that mediasoup-client opens to read the browser's codecs. |
| Media uses UDP on localhost | Chrome reaches the 127.0.0.1 announced address over TCP. UDP is used on real addresses. |
| Redis holds room state | Room state is in memory on one server. Redis runs in Docker but isn't connected until 3.1. |
| The client sends its name in `joinRoom` | The payload is `{ roomId, token, resume?, media? }`. The name comes from the join token. |
| Any code like `abc-defg-hij` is a meeting | Only codes saved in the `meetings` table are meetings. Unknown codes get `meeting-not-found`. |
| The client picks the meeting code | The server generates it in `POST /meetings`. |
| `AuthErrorCode` | It was renamed `ApiErrorCode` (in `packages/shared/src/auth.ts`). It also covers `meeting-not-found`. |
| PostgreSQL is on port 5432 | It's on **5433** (to avoid a local install). User `together`, database `together`. |
| `packages/shared` needs building | It doesn't. Node runs its TypeScript directly. |
| `legacy/client` or react-scripts still exist | Both were deleted in 0.3. |
| Email verification and password reset exist | They don't. They wait for an email service. |
| Signing out ends a call | It doesn't. It only affects the next join. Hosts and moderators remove people with `removeParticipant` (2.7). |
| Rooms hold any number of people | Up to `MAX_ROOM_SIZE`, a server setting (`config.maxRoomSize`, default 10; there is no shared constant any more). A full room's error carries `limit`. |
| The page shows one remote video (`remote`, `remoteStream`) | Since 2.4 `SocketContext` exposes `remoteStreams` (by participant), `activeSpeaker` and `lastLeft`; `components/VideoGrid.tsx` draws a tile per person. The test IDs `remote-name`, `remote-muted`, `remote-camera-off` and `remote-reconnecting` are on every remote tile. |
| Tile sizes come from CSS | `hooks/useTileLayout.ts` computes them from the grid's measured size. The page grid uses `minmax(0, 1fr)` tracks: plain `1fr` let the tiles grow the page and push the control bar off screen. |
| Chat is saved in the database | Since 2.5 it lives in memory per room (`apps/signaling/src/chat.ts`, last 200 messages) and goes when the room empties. Saving it is decided for 3.5, with retention and access rules: don't add a chat table before then. |
| The browser sends a chat message's name or sender | `sendChat` carries only `{ text }`. The server sets ID, time, sender and name, and cleans the text with `cleanChatText` (shared with the message box; max `CHAT_MESSAGE_MAX_LENGTH` = 1,000). Text is rendered as text, never HTML. |
| A chat message arrives once | It arrives as `chatMessage` and as the `sendChat` reply, and again in the `chat` history on a rejoin. The page merges by ID (`mergeChat` in `SocketContext`). |
| A raised hand is its own event | It's presence: `Participant.hand` (time raised, server clock, or null), sent through `participantUpdated` like mute. `raiseHand` replies with `self`, because the server never sends you your own `participantUpdated`. |
| Reactions are kept or replayed | They are passed on (`reaction`, to everyone including the sender) and forgotten; the join reply has none. Only the six in `REACTIONS` (`packages/shared/src/index.ts`) are accepted. |
| Rate limits live in each feature | Chat and reactions share `allowEvent` (`apps/signaling/src/limits.ts`). The general limits on every event come in 2.10; build them on this rather than adding another. |
| The browser decides who is host | The server does (`apps/signaling/src/roles.ts`). The creator is known only from the `creator` claim the join route signs into the token; `canModerate` (shared) is the one rule for who may act on whom, used by the server and by People to hide what isn't allowed. Never trust a role from the browser. |
| You get your own `participantUpdated` | You don't. Changes someone else makes to you come as `selfUpdated` with the reason; moderation replies carry `self` (handing over host changes the sender's role). |
| Mute is only `track.enabled` | Since 2.7 the server pauses a microphone producer whenever its owner's `media.audio` is false (`syncMicrophone` in `rooms.ts`, and `produce` starts it paused). A mute by someone else sets `mutedBy`: a rejoin can't turn the microphone back on, only `updateMedia` with audio on can. The server sends `selfUpdated` before the join reply so the page doesn't resend "on". |
| Removing a guest keeps them out | Only accounts are blocked (`RoomRules.removed`). Guests can come back as someone new; the lock is the tool. Roles, lock and removals are forgotten when the room empties. |
| Another control-bar button is free | The bar holds seven buttons, just fitting 390px phones (checked in the browser tests). Put new actions in a panel (as Reactions holds raise hand) rather than adding an eighth. |
| Old invite links still work | Codes created before 1.10 were never saved, so they show "This meeting doesn't exist". |
| A rate-limit failure needs a real attack to trigger | The unknown-code limiter (30 per 15 minutes) is easy to hit while testing with made-up codes. |

### Environment traps (this Windows machine)
- **Python isn't installed.** Edit files with the editor tools, not Python scripts.
- **`npm install` fails with "Cannot read properties of null (reading 'location')"** when run from the
  lowercase `c:\…` path. Run it from `C:\…` (in PowerShell, `Set-Location "C:\Users\…\Together"` first).
- **npm 12 blocks install scripts.** mediasoup's (which downloads its worker binary) is allowed through
  `allowScripts` in the root `package.json`. After changing the mediasoup version, approve it again
  (`npm install-scripts approve mediasoup`) and run `npm rebuild mediasoup`.
- **Media from a phone, or through the coturn container, needs a reachable address.** Set
  `MEDIASOUP_ANNOUNCED_ADDRESS` to the LAN address. The coturn container can't reach 127.0.0.1 on this
  machine.
- **`sed` and heredoc edits under Git Bash can silently miss lines.** Prefer exact-string edits, and
  re-check the result.
- Ports can stay held after a test run. Free them by finding the owning process with
  `Get-NetTCPConnection` and stopping it.
- Chromium's fake camera sometimes reports "in use by another app" when browser tests run back to back.
  Rerun the test before treating it as a bug.
- `/tmp` in Git Bash isn't `C:/tmp`. Use drive paths or relative paths inside scripts.

### Rules for not making things up
- Don't describe an API, setting or file without opening it first. Names here have changed between steps.
- Don't claim tests passed unless they were run in this session. Report failures with their output.
- Don't add packages, config keys or environment variables that a step doesn't need, and document every
  one you do add in `.env.example` and the README.
- If the roadmap and the code disagree, say so and ask. Don't silently "fix" either one.

---

## 3. Context

### What Together is
A lightweight, self-hosted alternative to Google Meet or Zoom. It grew out of an original 1:1 WebRTC app.

### Layout
| Path | Contents |
|---|---|
| `apps/signaling` | Express + Socket.IO + TypeScript. Auth (`src/auth`), meetings (`src/meetings`), rooms and presence (`src/rooms.ts`), chat (`src/chat.ts`), per-person send limits (`src/limits.ts`), the media server (`src/media/sfu.ts` for workers and routers, `src/media/handlers.ts` for transports, producers and consumers), shared HTTP helpers (`src/http.ts`), Drizzle schema (`src/db/schema.ts`) and migrations (`drizzle/`). |
| `apps/web` | Next.js 16 client. Contexts: `AuthContext` (tokens, `callApi`) and `SocketContext` (join, rejoin, peers, the media session). Media through the SFU lives in `src/lib/mediaSession.ts`; API helpers in `src/lib/api.ts`. |
| `packages/shared` | The event contract (`events.ts`), auth types and form rules (`auth.ts`), meeting types (`meetings.ts`) and meeting-code helpers. |

Local services (`npm run services:up`): PostgreSQL 17 on `:5433`, Redis 8 on `:6379` (not used yet) and
coturn on `:3478`. The signaling server is on `:5000`, with the media server on `:40000` (UDP and TCP);
the web app is on `:3000`.

### Where the roadmap stands
- **Done:** Phase 0, Phase 1 (1.1–1.10), and 2.1–2.7:
  - accounts, saved meetings and room-scoped join tokens
  - reconnection, TURN and device controls
  - presence: mute, camera, reconnecting, and the People panel
  - all media through the mediasoup SFU
  - group meetings of up to 10 in a video grid, with active-speaker highlighting
  - chat to everyone in the meeting, kept in memory while it is open
  - reactions and raised hands
  - roles: host, moderators, mute others (enforced at the server), remove, lock
- **Committed up to:** 2.1. Changes for 2.2–2.7 are uncommitted in the working tree on `production-new`.
- **Next:** 2.8, waiting room with host approval.
- **Decided for later:**
  - Paging tiles and a speaker-only layout wait until there's a need. Active speaker is highlighted
    only, never enlarged.
  - Saving chat in PostgreSQL belongs to 3.5 only.
  - No private chat messages for now.
  - Roles (2.7): creator is host, else first in; handover to creator, then moderator, then longest
    present; moderators act on participants only; removed accounts blocked until the meeting
    empties, guests not (lock instead); no turning others' cameras off. Pre-assigned co-hosts: 3.5.

### How a join works
1. The page calls `POST /meetings/:code/join`, sending the Bearer access token if signed in.
2. The server returns a ticket `{ token, expiresIn, name }`. The token is a 5-minute JWT for that one
   room.
3. The socket emits `joinRoom({ roomId, token, media })`. The server verifies the token and gets the
   room's router. The ack carries `self`, the other participants, the ICE servers, the router's RTP
   capabilities, and the producers already in the room.
4. The page loads a mediasoup `Device`, then sends `createTransport` (recv, then send),
   `connectTransport` and `produce` for each track. For each producer it sends `consume` and
   `resumeConsumer`; consumers start paused.
5. Changes go out as `participantUpdated`, `producerAdded` and `consumerClosed`. After a drop, the person
   stays in the room for 15 seconds (shown as "reconnecting"), and their media keeps flowing. Coming
   back fetches a new ticket and rejoins with `resume`:
   - **Same participant ID:** the session catches up with `sync()`.
   - **New ID** (the server restarted): the session is rebuilt.
