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

Optional: FFmpeg on the signaling server's machine to record meetings (e.g. `brew install ffmpeg` or
`apt install ffmpeg`), and whisper.cpp to transcribe them (see Recording and transcripts).

CI (`.github/workflows/ci.yml`) runs typecheck, lint, format check and build on every push to `master` and
`production-new`, and on pull requests. A second job runs every migration on an empty PostgreSQL and checks
that the committed migrations match the schema.

The signaling server reads `PORT`, `CORS_ORIGIN`, `DATABASE_URL`, `JWT_SECRET` and the settings below from the environment;
see `apps/signaling/.env.example`.
The web app connects to `NEXT_PUBLIC_SIGNALING_URL` (default `http://localhost:5000`); see `apps/web/.env.example`.

## Backing services

PostgreSQL, Redis, a TURN server (coturn) and S3-compatible storage (SeaweedFS) run in Docker for local
development. The signaling server needs PostgreSQL and Redis to start; calls use coturn when two browsers
cannot connect directly; shared files go to the storage (without it, file sharing is off).

```sh
npm run services:up      # start them all and wait until healthy
npm run services:down    # stop them (data is kept in Docker volumes)
```

| Service | Address | Notes |
|---|---|---|
| PostgreSQL 17 | `localhost:5433` | user `together`, password `together-dev`, database `together`. Port 5433 avoids a local install on 5432. |
| Redis 8 | `localhost:6379` | Which signaling server holds each meeting (see "Several signaling servers"). |
| coturn (TURN) | `turn:localhost:3478` | Time-limited credentials derived from `TURN_SECRET`. Relay ports 49160–49200/udp. |
| SeaweedFS (S3) | `http://localhost:8333` | Shared files and recordings. Keys `together` / `together-dev-storage` (`services/seaweedfs-s3.json`); the signaling server creates bucket `together-dev`. MinIO would do too, but its images are no longer published. |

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

### Scheduled meetings and history

Signed in, **My meetings** (in the account bar, or **Schedule for later** on the start page) schedules
meetings and lists the ones coming up.

- **Scheduling:** a title, a date and time, a length (5 minutes to 24 hours) and a time zone, which
  starts as the browser's. A meeting can repeat every day, every weekday, every week or every month,
  until a chosen day or with no end. Every occurrence uses the same code and link.
  - Repeats keep their local time in the meeting's time zone, so a weekly 10:00 meeting stays at 10:00
    across daylight-saving changes. A monthly meeting on the 31st skips months without one.
  - The rules are shared by the server and the page (`checkSchedule`, `occurrences`, `nextOccurrence` in
    `@together/shared`).
  - Only the creator can change or delete a meeting. Deleting it also deletes its history. A scheduled
    meeting can be joined at any time, like any other; the schedule is for calendars and reminders.
  - Guests can still start a meeting right away, but scheduling needs an account.
- **History:** each time a meeting's room is open (first person in to last person out) is saved as a
  session, with who attended and the chat (and its notes, files, recordings and analytics, below).
  - Everyone who gets in is recorded, guests included, also if their call then fails. People still in
    the waiting room are not.
  - Recording never holds up the meeting: if the database is slow or down, the meeting carries on and the
    history is incomplete (logged). A server that stopped with meetings open ends them when it restarts.
  - **Who can read it:** signed-in attendees, and the meeting's creator even if they weren't there.
    Guests have no history they can see. Anyone else gets "not found".
  - **How long it is kept:** `HISTORY_RETENTION_DAYS` (default 90) after the session ends; the hourly
    clean-up deletes older sessions with their attendees and chat.
  - Pages: `/history` and `/history/<id>`.
- **API:** `POST /meetings` takes an optional `{ title, schedule }`; `PATCH` and `DELETE /meetings/<code>`
  (creator only, `not-your-meeting` otherwise); `GET /meetings/mine`; `GET /meetings/history` (newest
  first, 30 at a time, `?before=` for older); `GET /meetings/history/<id>`. The server side is
  `apps/signaling/src/meetings/routes.ts` and `history.ts`; the tables are `meeting_sessions`,
  `meeting_attendees` and `chat_messages` (migration `0002_meeting_history`).

### Calendar and reminders

- **Add to calendar:** each meeting in My meetings has **Add to Google Calendar**, which opens Google's
  new-event page filled in, and a **.ics** download that every calendar app opens (Apple Calendar,
  Outlook, Thunderbird). Both carry the repeat rule and the meeting's time zone, and the link; the .ics
  adds a reminder 10 minutes before. Downloading it again updates the same event. The code is
  `apps/web/src/lib/calendar.ts`.
  - The .ics names the time zone (`TZID=Europe/London`) without a `VTIMEZONE` block. Google, Apple and
    recent Outlook understand that; an old calendar app may show the time in UTC.
- **Reminders:** while the app is open in any tab, 5 minutes before one of your meetings starts a notice
  appears at the bottom of the page with **Join**, and, if you allowed it (**Turn on** in My meetings), a
  browser notification. Clicking it opens the meeting. Nothing shows if you are already in it, and each
  reminder shows once across tabs. The list is fetched again every 10 minutes and after every change.
  - Email reminders wait until the server has an email service.
  - Only meetings you scheduled are reminded; invitations to other people's meetings would need
    invitees, which don't exist yet.

### Files and notes

- **Sharing a file:** the paperclip in the chat sends a file to everyone in the meeting, with whatever is in
  the message box. Any type, up to `FILE_MAX_MB` (default 25 MB), at most `FILES_PER_MEETING` (100) per
  meeting. Clicking it downloads it; it is never opened in the page.
- **How:** files go straight from the browser to S3-compatible storage, never through the signaling server.
  1. `requestUpload` records the file and returns a signed form (a presigned POST) that can write that one
     object, with that content type, up to the size asked, for 5 minutes.
  2. The browser posts the file there.
  3. `shareFile` checks the stored file is there and no larger than asked, then posts it to the chat.
  4. `fileLink` returns a signed download link, valid 5 minutes, that always downloads (`attachment`,
     sent as `application/octet-stream`).
- **Who can get it:** everyone in the meeting while it is open; afterwards the same people as its history
  (signed-in attendees and the creator), from the history page. Files are kept and deleted with the
  history (`HISTORY_RETENTION_DAYS`), and with the meeting if it is deleted. The stored file is deleted
  first, so none is left behind without a record. Uploads never shared are deleted after an hour.
- **Notes:** the **Notes** button opens one shared plain-text pad for the meeting, up to 20,000 characters.
  Everyone in it can edit, guests included, and sees changes as they're made, with who made the last one.
  - Each change carries the version it was made on. If two people type at once the server refuses the
    stale one, and that page merges its typing into the latest notes (`rebaseEdit` in `@together/shared`)
    and sends again, so nobody's typing is lost. Edits in different places both stay; edits to the same
    words keep both, the later typing after the earlier.
  - Saved with the meeting's history a few seconds after each change and when the meeting ends; shown on
    the history page.
- **Storage settings** (`apps/signaling/.env.example`): `S3_BUCKET`, `S3_ACCESS_KEY_ID`,
  `S3_SECRET_ACCESS_KEY`, `S3_REGION`, `S3_ENDPOINT` (leave out for AWS S3), `S3_PUBLIC_ENDPOINT` (if
  browsers reach the storage at another address), `S3_FORCE_PATH_STYLE`. In production, without
  `S3_BUCKET`, file sharing is off; if the storage can't be reached at startup it is off too, and meetings
  work as before (`/health` says `"storage": "off"`).
- **CORS:** browsers upload to the bucket directly, so it must allow the web app's address. In development
  the signaling server sets this rule itself. In production, set it on the bucket, e.g. for AWS S3:

  ```json
  [{ "AllowedOrigins": ["https://meet.example.com"], "AllowedMethods": ["POST", "GET"], "AllowedHeaders": ["*"], "MaxAgeSeconds": 3600 }]
  ```
- The code is `apps/signaling/src/storage.ts`, `files.ts` and `notes.ts`; on the page,
  `components/Chat.tsx`, `components/Notes.tsx` and `hooks/useMeetingNotes.ts`.

### Recording and transcripts

- **Recording:** the host has a **Record** button. Everyone in the meeting sees a red **Recording**
  indicator with how long it has run and who started it, and is told when it starts and stops; anyone
  who joins while it records is told too. Only the host can start or stop it (the server refuses anyone
  else). It stops when the host stops it, when the meeting ends, or after `RECORDING_MAX_MINUTES`
  (default 240).
- **How:** the server copies every microphone, camera, shared screen and shared tab's sound in the room
  to its own FFmpeg process (a plain RTP transport per producer on the room's mediasoup router), which
  writes it to a file without re-encoding: cheap during the call. A camera turned on or a share started
  while it records gets a file from then.
  - When it stops, one FFmpeg run makes the files into one MP4 (H.264 1280×720 and AAC) in the
    background, one recording at a time: everyone's sound mixed, each camera in its own cell of a grid (as many as
    were on at once), and a shared screen filling the picture while it is shared. It
    is uploaded to the storage (`recordings/<session>/<id>.mp4`) and the files on disk are deleted.
  - A server that stops mid-recording loses it; at its next start it marks it failed.
- **Transcripts:** with whisper.cpp set up (`WHISPER_PATH`, `WHISPER_MODEL`), each person's microphone
  is then transcribed separately on the server, so each line says who said it, with its time in the
  recording. Nothing leaves the server. Without whisper.cpp there is no transcript.
- **In the history:** each recording, with its download, who started it, when it will be deleted and its
  transcript, for the same people who can read the meeting's history. The page refreshes by itself while
  a recording is being prepared. Recordings are deleted `RECORDING_RETENTION_DAYS` (default 30) after
  they end, sooner than the rest of the history, the video first; and with the meeting if it is deleted.
- **Needs:** the storage (see Files and notes) and FFmpeg with libx264 (`FFMPEG_PATH`, default `ffmpeg`);
  disk space in `RECORDING_DIR` while recording (at the default bitrate limits, up to about 0.7 GB an
  hour per person, and as much again for a shared screen); and spare CPU afterwards for encoding and
  transcribing. Without storage or FFmpeg the
  Record button is not shown and `/health` says `"recording": "off"`.
- The code is `apps/signaling/src/media/recorder.ts`; on the page, the Record button in
  `components/VideoController.tsx`, the indicator in `components/Room.tsx`, and the history in
  `components/MeetingHistory.tsx`. The table is `recordings` (migration `0004_recordings_and_analytics`).

### Meeting analytics

The meeting's creator, and nobody else, sees analytics on each past meeting's history page: how long it
lasted, how many people were in it over time (a chart), and for each attendee how long they talked and
how good their connection was (the share of the server's checks that found it good, weak or poor).

- Talk time comes from the server's audio level observer: each half second a microphone is above
  -50 dBov counts. Muted microphones send nothing, so they never count.
- Connection quality uses the same checks as the in-call indicator (every 2 seconds while media flows;
  see Video quality and weak connections).
- Both are saved with the attendee when they leave the meeting, so a server that crashes loses the
  numbers of the people in its meetings at the time. The columns are on `meeting_attendees`.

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
  meeting is full and how many it holds. The limit is there because each browser receives and decodes
  everyone's camera (in the size its tiles need, since 3.3).
- **Server limit:** one server holds up to 50 people in meetings at once (`MAX_SERVER_USERS`), across
  all meetings. After that, newcomers are told the service is busy. Set it from the server's bandwidth:
  a room of *n* costs at most about *n* × (*n* − 1) × 1 Mbit/s going out (see `apps/signaling/.env.example`).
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
- **History:** the meeting keeps its last 200 messages in memory while it is open, so people who join
  late, or reload the page, see the conversation. Every message is also saved with the meeting's history
  in the database, kept for 90 days and readable by signed-in attendees and the creator (see
  [Scheduled meetings and history](#scheduled-meetings-and-history)).
- **While the panel is closed:**
  - The Chat button counts unread messages.
  - New messages show briefly above the control bar.
  - What you were writing is kept.
- **Limits:** each person can send 5 messages in any 5 seconds. A refused message comes back to the
  box with the reason, to send again. While the connection to the server is down, sending waits.
- **API:** `sendChat({ text })`, which replies with the message or why it was refused. Everyone in the
  room gets `chatMessage`, and the `joinRoom` reply carries `chat`, the recent messages. The server
  side is `apps/signaling/src/chat.ts`, and the panel is `apps/web/src/components/Chat.tsx`.

### Video quality and weak connections

- **Simulcast:** each camera is sent in three sizes at once (180p, 360p and 720p, at most 0.1, 0.3 and
  0.9 Mbit/s; the camera is asked for 720p). Each person receives every camera in the size their tiles
  need: small tiles in a full grid or the presentation strip get a small size, a large tile the largest
  (`setConsumerLayer`, from the tile height and the screen's pixel density). Shared screens are sent in
  one size.
- **Weak connections:** when someone's connection can't carry the size they asked for, the media server
  sends them a smaller one, and none when even the smallest won't fit. Their page shows that tile as
  "Video paused: weak connection" (`consumerLayers`); sound keeps flowing, and the video comes back by
  itself.
- **Audio only:** a switch in Settings stops receiving anyone's camera (screens and sound still come).
  When your connection stays poor for 10 seconds, the page suggests it above the control bar.
- **Network indicator:** the media server scores each person's connection from mediasoup's own scores
  (0–10, from packet loss and retransmissions): the worse of their upload (their weakest producer) and
  their download (the average of what they receive). 7 and up is good, 4–6 weak, below 4 poor
  (`Participant.network`, `src/media/quality.ts`). It is checked every 2 seconds and a change must hold
  for two checks. A weak or poor connection shows as a signal icon on the tile and in People, yours
  included; a good one shows nothing.

### Background blur

**Blur my background** in Settings blurs everything behind you, on your own preview and for everyone else.

- It runs in the browser with MediaPipe's selfie segmentation (`@mediapipe/selfie_segmentation`,
  Apache-2.0): each camera frame is split into you and the background, the background is blurred on a
  canvas, and the canvas is sent instead of the camera (30 frames per second, paced by a worker so it keeps
  going in a background tab). Nothing leaves the browser for it.
- The model files are served by the app itself from `/mediapipe`, not from a CDN: `npm run dev` and
  `npm run build` copy them out of `node_modules` first (`apps/web/scripts/copy-mediapipe.mjs`; the copy
  is not committed).
- The choice is remembered on this device. Settings shows "Starting…" while the model loads, and says so
  if blur can't run (no WebGL or canvas capture), in which case the plain camera is sent.
- It costs CPU: on a slow computer, video may drop frames with blur on.
- The code is `apps/web/src/lib/backgroundBlur.ts` and `apps/web/src/hooks/useBackgroundBlur.ts`.

### Screen sharing

- **Presenting:** the **Present** button in the control bar opens the browser's picker (a screen, a
  window or a tab). Chrome and Edge also offer to share a tab's sound, which everyone hears with the
  share. Phones and tablets can't share a screen, so the button only appears where the browser can.
- **One at a time:** starting a share while someone else presents takes over; they are told "Bob is
  presenting now, so yours stopped".
- **Layout:** while someone presents, their screen fills the main area (letterboxed, never cropped) and
  everyone's tiles move to a strip beside it, or below it on a tall screen. The presenter sees "You're
  presenting to everyone" with a Stop button instead of their own screen.
- **Stopping:** the Present button again, the browser's own "Stop sharing", or a host or moderator from
  People ("Stop presenting"; moderators can stop participants only, as with mute). Stopping is never
  refused by the rate limits. A share ends with the call: it doesn't carry over to another server.
- **Server:** each piece of media is a producer with a source (`mic`, `camera`, `screen`,
  `screen-audio`); `Participant.presenting` says who is sharing. A share's sound is accepted only with its
  picture, doesn't move the active-speaker highlight, and isn't affected by muting. While someone shares,
  they may send `MEDIASOUP_SCREEN_BITRATE` (1.5 Mbit/s) more than the usual limit.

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

### Several signaling servers

More than one signaling server can run behind the same web app. Each meeting lives on one server,
because everything about it (its people, roles, chat and media router) is in that server's memory.
Redis records which server that is (`apps/signaling/src/cluster.ts`):

- **Joining:** `POST /meetings/:code/join` can go to any server. Its ticket names the server holding the
  meeting (`server`), and the page connects Socket.IO there. A meeting nobody holds goes to the least
  loaded server (by people in meetings against `MAX_SERVER_USERS`), and is reserved for it.
- **Checking:** the server checks it holds the meeting when someone joins. If another server took it
  meanwhile, the page is told `moved` and asks for a new ticket.
- **Heartbeat:** every 5 seconds each server records that it is alive and how full it is, and renews
  the meetings it holds. When the last person leaves, the meeting is let go.
- **A server stops:** it is forgotten after 15 seconds. Pages cut off for 8 seconds ask for a new ticket,
  which sends them to another server once the old one is forgotten. The meeting starts afresh there:
  chat history, roles and the lock are lost with the old server.
- **Redis goes down:** each server carries on alone, holding whatever meetings people bring to it.
  `/health` reports `redis: "down"` without failing, so a load balancer does not take every server out.

Each server needs `REDIS_URL`, its own `SIGNALING_PUBLIC_URL` (browsers connect to it directly), its
own media ports and announced address, and a stable `SERVER_ID` (see `apps/signaling/.env.example`).
The HTTP API (`NEXT_PUBLIC_SIGNALING_URL`) can be any of them, or a load balancer in front of all.
To try two locally, start a second one with `PORT=5001 MEDIASOUP_PORT=41000 npm run dev:signaling`.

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
