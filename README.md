# Together

Real-time video conferencing built on WebRTC.

See [docs/ROADMAP.md](docs/ROADMAP.md) for the plan of action and progress.

## Layout

| Path | What it is |
|---|---|
| `apps/signaling` | Node + Socket.IO signaling server, which also runs the mediasoup media server (SFU) |
| `apps/web` | Next.js client, run as a Node server (`next start`) so meeting links like `/room/abc-defg-hij` need no host rewrite rules |
| `packages/shared` | Code shared by client and server: the Socket.IO event contract and meeting-code helpers. Node runs it as TypeScript directly, so it has no build step |

## Setup

Requires Node 22.18+ (for running TypeScript without a build step; CI uses Node 24). On install, mediasoup
downloads its prebuilt media worker for this platform from its GitHub releases (npm 12 asks for this
install script to be allowed; `allowScripts` in `package.json` allows it). From the repo root:

```sh
npm install              # installs every workspace
npm run services:up      # PostgreSQL, Redis and coturn in Docker (see below)
npm run db:migrate       # brings the database up to date; run again after pulling new migrations
npm run dev:signaling    # signaling server on :5000, reloads on change
npm run dev:web          # web app on http://localhost:3000
npm run build            # compiles all workspaces
npm run start -w apps/web  # serves the built web app on http://localhost:3000
npm run typecheck        # type-checks all TypeScript workspaces
npm run lint             # ESLint over the whole repo
npm run format           # Prettier; format:check only reports
```

CI (`.github/workflows/ci.yml`) runs typecheck, lint, format check and build on every push to `master` and
`production-new`, and on pull requests. A second job runs every migration on an empty PostgreSQL and checks
that the committed migrations match the schema.

The signaling server reads `PORT`, `CORS_ORIGIN`, `DATABASE_URL`, `JWT_SECRET` and the settings below from the environment;
see `apps/signaling/.env.example`.
The web app connects to `NEXT_PUBLIC_SIGNALING_URL` (default `http://localhost:5000`); see `apps/web/.env.example`.

## Backing services

PostgreSQL, Redis and a TURN server (coturn) run in Docker for local development. The signaling server needs
PostgreSQL to start; calls use coturn when two browsers cannot connect directly; Redis is connected in a later
roadmap step.

```sh
npm run services:up      # start all three and wait until healthy
npm run services:down    # stop them (data is kept in Docker volumes)
```

| Service | Address | Notes |
|---|---|---|
| PostgreSQL 17 | `localhost:5433` | user `together`, password `together-dev`, database `together`. Port 5433 avoids a local install on 5432. |
| Redis 8 | `localhost:6379` | |
| coturn (TURN) | `turn:localhost:3478` | Time-limited credentials derived from `TURN_SECRET`. Relay ports 49160–49200/udp. |

The defaults are for local development only; override them in a root `.env` (see `.env.example`).
To test calls from a phone on the same Wi-Fi, set `TURN_EXTERNAL_IP` to this machine's LAN address.

### Database

The tables are described in `apps/signaling/src/db/schema.ts` (Drizzle ORM). Every change to them is a
numbered SQL migration in `apps/signaling/drizzle/`, committed with the code that needs it:

```sh
npm run db:generate -- --name add_something   # after editing schema.ts: writes the next migration; review it
npm run db:migrate                            # applies migrations this database has not run yet
```

- Never edit a migration that has been committed; add a new one.
- The signaling server refuses to start if the database is unreachable or a migration has not been applied,
  and says which. `GET /health` answers 503 with `"database": "down"` while the database is unreachable.
- `db:migrate` is safe to run again and from several places at once (a lock makes later runs wait). In
  production, run `node apps/signaling/dist/db/migrate.js` with `DATABASE_URL` set, before starting the new
  version of the server.
- Rules that must always hold are enforced by PostgreSQL itself: emails are unique regardless of capital
  letters, and meeting codes must look like `abc-defg-hij`.

### Accounts

People can create an account (name, email, password) and sign in from the start page; joining and
starting meetings still works without one. Signed in, your name is shown to the other person in a call.

- The API is on the signaling server under `/auth` (`signup`, `login`, `refresh`, `logout`, `me`); see
  `apps/signaling/src/auth/routes.ts`. Form rules live in `@together/shared`, so the page and the server
  agree.
- Passwords are hashed with scrypt. Logins answer the same way, in about the same time, whether or not an
  email has an account. Failed logins and new sign-ups are rate-limited.
- The **access token** (a JWT, 15 minutes) is kept only in the page's memory. The **refresh token** is an
  httpOnly, `SameSite=Strict` cookie limited to `/auth`, stored on the server only as a hash. Each refresh
  token works once: refreshing returns a new one. If an old one comes back, it was copied, so that whole
  sign-in is ended everywhere.
- Browser tabs take turns refreshing (Web Locks), and signing in or out in one tab updates the others.
- Production needs `JWT_SECRET` and an explicit `CORS_ORIGIN`, and serves cookies as `Secure` (HTTPS).
  The web app and the signaling server must be on the same site (e.g. `meet.example.com` and
  `api.example.com`) for the cookie to be sent.
- Not yet: email verification and password reset (they need an email service).

### Meetings and join tokens

Meetings live in the database. **New meeting** asks the server for one (`POST /meetings`), and the server
picks the code; signed in, you are saved as its creator. A code that is not a meeting is reported on the
start page ("There's no meeting with that code") or on the meeting page ("This meeting doesn't exist").

- To enter a meeting, the page first gets a **join token** (`POST /meetings/<code>/join`): a signed JWT,
  valid 5 minutes, for that one meeting, carrying the name the others will see (your account's name, or
  "Guest"). The signaling server refuses `joinRoom` without a valid token for that room, so a browser
  cannot pick its own name, enter a meeting that does not exist, or reuse a token for another meeting.
- Every other signaling event (media requests, microphone/camera updates, chat, reactions, raised hands,
  leaving) only acts inside
  the room the connection was admitted to. Coming back after a dropped connection fetches a fresh token.
- Join tokens and access tokens are signed with the same `JWT_SECRET` but for different audiences, so
  neither is accepted in place of the other.
- Starting meetings, and looking up codes that are not meetings, are rate-limited per network address,
  which makes guessing codes impractical.
- **Signaling limits:** every event a page sends has a rate limit (`apps/signaling/src/limits.ts`), set
  well above what a page needs; past it the reply is `too-fast`. Leaving, turning your microphone or
  camera off, and lowering your hand are never refused. Unknown events are dropped, a connection that
  keeps being refused is disconnected, messages over 64 KB close the connection, and new connections are
  limited per network address (`MAX_CONNECTIONS_PER_MINUTE`, default 60).
- The API is in `apps/signaling/src/meetings/routes.ts`; the types are in `packages/shared/src/meetings.ts`.

### Who is in the meeting

The server keeps each room's participants: their name, whether they joined as a guest, whether their
microphone and camera are on, whether their hand is raised, and whether they are connected or
reconnecting. Everyone gets the list when
joining and every change after that (`participantUpdated`). **People** in the control bar lists everyone.
Room state is kept in memory on one server for now; Redis comes with roadmap step 3.1.

### The video grid

Everyone in the meeting has a tile, sized to fill the screen: the others first, you last. Each tile
shows the person's name and whether they are muted, have their camera off, or are reconnecting. Alone,
a tile with the invite link takes the others' place.

- **Active speaker:** whoever is talking gets a green border, and it moves as people take turns. The
  media server works it out from everyone's microphone and tells the room when it changes
  (`activeSpeaker`), so everyone sees the same person highlighted. Someone who mutes, or leaves, loses
  the highlight.
- **Layout:** tiles keep a 16:9 shape. The page tries every number of columns and keeps the one with the
  largest tiles, so 4 people make a 2 × 2 grid on a laptop and a column on a phone.
- **Room limit:** meetings hold up to 10 people (`MAX_ROOM_SIZE`). After that, newcomers are told the
  meeting is full and how many it holds. The limit is there because each browser receives everyone's
  video at full quality until simulcast (roadmap 3.3).
- **Server limit:** one server holds up to 50 people in meetings at once (`MAX_SERVER_USERS`), across
  all meetings. After that, newcomers are told the service is busy. Set it from the server's bandwidth:
  a full room of *n* costs about *n* × (*n* − 1) × 1.5 Mbit/s going out (see `apps/signaling/.env.example`).
- **When someone leaves,** the others see "Alice left" (or "lost their connection") for a few seconds,
  and the grid closes up.

### Chat

**Chat** in the control bar opens the meeting's chat. Messages go to everyone in the meeting; there are
no private messages yet.

- **What a message can hold:** plain text, up to 1,000 characters, with line breaks (Shift+Enter).
  - Web addresses (`http`/`https`) become links that open in a new tab.
  - Nothing else is formatted, and HTML shows as text.
  - Invisible control characters, and those that reverse the direction of text, are removed.
  - The message box and the server apply the same rule (`cleanChatText` in `@together/shared`).
- **Who sent it:** the server sets each message's ID, time, sender and name, so nobody can post as
  someone else.
- **History:** the meeting keeps its last 200 messages while it is open. People who join late, or
  reload the page, see the conversation. When the last person leaves, the chat is gone: nothing is
  saved to the database. Saving chat comes with meeting history (roadmap 3.5).
- **While the panel is closed:**
  - The Chat button counts unread messages.
  - New messages show briefly above the control bar.
  - What you were writing is kept.
- **Limits:** each person can send 5 messages in any 5 seconds. A refused message comes back to the
  box with the reason, to send again. While the connection to the server is down, sending waits.
- **API:** `sendChat({ text })`, which replies with the message or why it was refused. Everyone in the
  room gets `chatMessage`, and the `joinRoom` reply carries `chat`, the recent messages. The server
  side is `apps/signaling/src/chat.ts`, and the panel is `apps/web/src/components/Chat.tsx`.

### Reactions and raised hands

**Reactions** in the control bar opens the reactions and the raise-hand button.

- **Reactions:** 👍 ❤️ 😂 😮 👏 🎉.
  - Each rises over the sender's tile for everyone, them included, for about four seconds.
  - With reduced motion turned on, it fades in place instead.
  - Screen readers hear "Alice reacted with thumbs up".
  - The server passes on only these six, from the person it knows sent them, and keeps none.
  - Each person can send 10 in any 5 seconds.
- **Raised hand:** it is part of each person's presence, like being muted (`hand` on a participant:
  the time it went up, by the server's clock).
  - The others see it on the tile, as a short "Alice raised their hand" notice, and in **People**, where
    raised hands come first in the order they went up.
  - While your hand is up, the Reactions button shows a hand.
  - It stays up through a reconnect and goes when you leave.
  - You lower it yourself; the host and moderators can also lower it (see Roles).
- **API:** `react({ emoji })`, which everyone in the room gets as `reaction`, and
  `raiseHand({ raised })`, which replies with you as the room sees you. The others get
  `participantUpdated`.

### Roles

Every meeting has one **host** and may have **moderators**; everyone else is a **participant**. Roles
show on the tiles and in **People**.

- **Who is host** (rules in `apps/signaling/src/roles.ts`):
  - The account that created the meeting, whenever it is in it. The server knows this from a
    `creator` claim it signs into the join token; a browser can't claim it.
  - In a meeting started as a guest, the first person in.
  - A creator who joins takes the role back, unless a host handed it to someone (then they join as
    moderator).
  - A host who is reconnecting keeps the role. When the host leaves for good, it passes to the creator's
    account if present, then to a moderator, then to whoever has been there longest.
- **What each role can do:**

  | | Mute others | Lower hands | Remove | Make moderator or host | Lock |
  |---|---|---|---|---|---|
  | Host | anyone | anyone | anyone | yes | yes |
  | Moderator | participants | participants | participants | no | no |
  | Participant | no | no | no | no | no |

  The People panel offers only what your role allows, but the server checks every request anyway.
  Handing over the host role makes you a moderator. Removing someone and handing over the host role
  each ask once more.
- **Mute** stops the microphone at the media server, not only on the page: the server passes on
  someone's microphone only while it is on, whoever turned it off. Only the person can turn it back on;
  a rejoin doesn't undo it. Nobody can turn someone else's camera off or microphone on.
- **Remove:** the person sees "You were removed from the meeting"; the others see who was removed.
  A signed-in account can't come back while the meeting is open. A guest can (a new tab is a new
  guest, so they can't be recognised): lock the meeting to keep them out.
- **Lock** (host, from People): newcomers see "This meeting is locked". People reconnecting within the
  grace period, and the creator's account, still get in. People already in the waiting room stay there
  and can still be admitted.
- Roles, the lock, the waiting room setting and removed accounts are kept in memory and forgotten when
  the meeting empties. Assigning co-hosts in advance comes with scheduled meetings (roadmap 3.5).
- **API:** `muteParticipant`, `lowerHand`, `removeParticipant` (each `{ id }`), `setRole({ id, role })` and
  `lockRoom({ locked })`. Each replies `ok` with your own state, or `not-in-room`, `invalid`,
  `not-found` or `not-allowed`. The person affected gets `selfUpdated` (or `removed`); everyone gets
  `participantUpdated`, `peerLeft` with reason `removed`, or `roomLocked`. Joining can fail with
  `locked` or `removed`.

### Waiting room

Some people ask to join instead of walking in, and wait until the host or a moderator lets them in.

- **Who waits** (rules in `apps/signaling/src/roles.ts`, `mustWait`): guests always. Signed-in accounts
  only while the host has turned on **Everyone asks to join** (in People; off when a meeting starts).
  Never the meeting's creator, someone reconnecting to a place they hold, or the first person into an
  empty meeting, since nobody could let them in.
- **While waiting** the page says "Asking to join…". Someone waiting gets nothing from the meeting (no
  media, chat or participant list), and only the host and moderators see them.
- **The host and moderators** see "Alice is asking to join. Review" above the control bar and a count on
  the People button. People lists everyone waiting, oldest first, with **Admit** and **Deny**. Admitting
  into a full meeting is refused. Becoming moderator shows the list; losing the role hides it.
- **Denied** people see "You weren't let in" and can ask again.
- A waiting place belongs to the connection. If it drops, or the page closes, the request goes, and
  coming back asks again at the back of the list. If everyone in the meeting leaves, the people waiting
  are told (`waitingReset`) and ask again automatically; the first one back starts the meeting afresh as
  host. Turning the setting off doesn't admit anyone already waiting.
- At most 50 people (`WAITING_ROOM_LIMIT`) can wait for one meeting; more get `waiting-full`.
- **API:** `joinRoom` replies `{ ok: "waiting" }`. The answer comes later as `admitted` (the same success
  shape as a join reply), `denied({ by })` or `waitingReset`. `admitParticipant({ id })` and
  `denyParticipant({ id })` (host and moderators; `id` from the waiting list) and
  `setWaitingRoom({ on })` (host) reply like the moderation events. Admitting can also fail with
  `room-full`. The host and moderators get `waitingList({ waiting })` whenever it changes, and the join
  reply carries `waitingRoom` and `waiting`. Everyone gets `waitingRoomChanged({ on, by })`.

### Media server (SFU)

Calls go through the server: each browser sends its camera and microphone to it once, and it forwards
them to everyone else in the meeting. This uses [mediasoup](https://mediasoup.org), which runs inside the
signaling server (`apps/signaling/src/media/`) and in the browser (`apps/web/src/lib/mediaSession.ts`).

- **Workers:** separate processes that move the media, one CPU core each (`MEDIASOUP_WORKERS`). Each
  listens on a single port for UDP and TCP, starting at 40000 (`MEDIASOUP_PORT`).
- **Routers:** each meeting gets one when the first person joins, on the next worker in turn. It is
  closed when the last person leaves.
- **Transports:** each person has two connections to the server, one to send and one to receive. A
  dropped connection to the signaling server doesn't stop them, so the call carries on while the page
  reconnects. If the media path itself breaks, the page repairs it with an ICE restart.
- **Who can receive what:** each browser only acts on its own connections, and can only receive what
  someone in the same meeting is sending.
- **The announced address:** browsers must be able to reach the server at the address it announces.
  In development that is 127.0.0.1, so only browsers on this machine can join (Chrome then uses TCP to
  port 40000). To test from a phone on the same Wi-Fi, set `MEDIASOUP_ANNOUNCED_ADDRESS` (and
  `TURN_EXTERNAL_IP`) to this machine's LAN address.
- **Production:** set `MEDIASOUP_ANNOUNCED_ADDRESS` to the server's public IP address, and open the
  worker ports for UDP and TCP.
- **Restarts:** if the server restarts, everyone's media restarts with it. The pages rejoin and set
  their media up again by themselves, within a few seconds.

### STUN and TURN

Browsers get their STUN/TURN settings from the signaling server each time they join a room, with TURN
credentials made for that connection (valid 12 hours, derived from `TURN_SECRET`; the secret never leaves the
server). In development nothing needs setting: STUN uses Google's public server and TURN uses the coturn
above. In production (`NODE_ENV=production`) TURN stays off until `TURN_URLS` and `TURN_SECRET` are set.
See `apps/signaling/.env.example` for every setting.

### When connections drop

- **Connection to the signaling server drops** (Wi-Fi blip, laptop sleep): the call keeps running, because
  media has its own connections to the media server. The page shows "Reconnecting…" and rejoins on its own. If it is
  back within 15 seconds (`RECONNECT_GRACE_SECONDS`), the other person only sees "reconnecting…" by
  your name; after that they see "The other person lost their connection", and the call is set up again
  once it returns.
- **The media path breaks** (switching networks, a relay restarting): the call repairs itself with an ICE
  restart, showing "Reconnecting…" meanwhile. If nothing works for 30 seconds, the call ends with a message.
- **Closing the tab or hanging up** tells the other person at once.

To check the relay works, start the signaling server with `ICE_TRANSPORT_POLICY=relay`: every call then
reaches the media server through TURN, as it would on a network that blocks direct connections. The coturn
container cannot reach 127.0.0.1 on this machine, so also set `MEDIASOUP_ANNOUNCED_ADDRESS` to this
machine's LAN address. If no route works, the call ends after 20 seconds with "Couldn't connect to the
meeting's media server".

To try a call, run both servers and open the app in two browser windows. In one, press **New meeting** and copy the invite link (like `http://localhost:3000/room/abc-defg-hij`); in the other, paste the link (or just the code, like `abc-defg-hij`) into **Join**. Open more windows with the same link to see the grid fill up.
