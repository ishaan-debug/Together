# Together

Real-time video conferencing built on WebRTC.

See [docs/ROADMAP.md](docs/ROADMAP.md) for the plan of action and progress.

## Layout

| Path | What it is |
|---|---|
| `apps/signaling` | Node + Socket.IO signaling server |
| `apps/web` | Next.js client, run as a Node server (`next start`) so meeting links like `/room/abc-defg-hij` need no host rewrite rules |
| `packages/shared` | Code shared by client and server: the Socket.IO event contract and meeting-code helpers. Node runs it as TypeScript directly, so it has no build step |

## Setup

Requires Node 22.18+ (for running TypeScript without a build step; CI uses Node 24). From the repo root:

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
- Every other signaling event (offers and answers, microphone/camera updates, leaving) only acts inside
  the room the connection was admitted to. Coming back after a dropped connection fetches a fresh token.
- Join tokens and access tokens are signed with the same `JWT_SECRET` but for different audiences, so
  neither is accepted in place of the other.
- Starting meetings, and looking up codes that are not meetings, are rate-limited per network address,
  which makes guessing codes impractical.
- The API is in `apps/signaling/src/meetings/routes.ts`; the types are in `packages/shared/src/meetings.ts`.

### Who is in the meeting

The server keeps each room's participants: their name, whether they joined as a guest, whether their
microphone and camera are on, and whether they are connected or reconnecting. Everyone gets the list when
joining and every change after that (`participantUpdated`). In a call you see when the other person mutes,
turns their camera off, or is reconnecting, and **People** in the control bar lists everyone. Room state
is kept in memory on one server for now; Redis comes with roadmap step 3.1.

### STUN and TURN

Browsers get their STUN/TURN settings from the signaling server each time they join a room, with TURN
credentials made for that connection (valid 12 hours, derived from `TURN_SECRET`; the secret never leaves the
server). In development nothing needs setting: STUN uses Google's public server and TURN uses the coturn
above. In production (`NODE_ENV=production`) TURN stays off until `TURN_URLS` and `TURN_SECRET` are set.
See `apps/signaling/.env.example` for every setting.

### When connections drop

- **Connection to the signaling server drops** (Wi-Fi blip, laptop sleep): the call keeps running, because
  media goes directly between the browsers. The page shows "Reconnecting…" and rejoins on its own. If it is
  back within 15 seconds (`RECONNECT_GRACE_SECONDS`), the other person only sees "reconnecting…" by
  your name; after that they see "The other person lost their connection", and the call is set up again
  once it returns.
- **The media path breaks** (switching networks, a relay restarting): the call repairs itself with an ICE
  restart, showing "Reconnecting…" meanwhile. If nothing works for 30 seconds, the call ends with a message.
- **Closing the tab or hanging up** tells the other person at once.

To check the relay works, start the signaling server with `ICE_TRANSPORT_POLICY=relay`: every call then goes
through TURN, as it would on a network that blocks direct connections. If no route works, the call ends after
20 seconds with "Couldn't connect to the other person".

To try a call, run both servers and open the app in two browser windows. In one, press **New meeting** and copy the invite link (like `http://localhost:3000/room/abc-defg-hij`); in the other, paste the link (or just the code, like `abc-defg-hij`) into **Join**. Calls are one-to-one for now, so a third person sees that the meeting is full.
