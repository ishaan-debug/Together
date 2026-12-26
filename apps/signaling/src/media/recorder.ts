// Recording meetings (roadmap 3.8) and transcribing them (3.9).
//
// While a meeting is recorded, the server copies everything sent in its room to FFmpeg: each
// producer (a microphone, a camera, a shared screen and its sound) gets a plain RTP transport on the
// room's router, and an FFmpeg process on this machine that writes the stream to its own file as it
// arrives, without re-encoding, so recording costs little CPU during the call. Someone who joins, turns
// their camera on or starts sharing while it records gets a new file from then; a file ends when its
// producer closes.
//
// When the recording stops (the host stops it, the meeting ends, or it reaches RECORDING_MAX_MINUTES),
// the files are made into one MP4 in the background, one recording at a time: everyone's sound mixed,
// cameras in a grid, and a shared screen filling the picture while it is shared. The MP4 goes to the
// S3 storage, the files on disk are deleted, and it appears in the meeting's history.
//
// If whisper.cpp is set up (WHISPER_PATH and WHISPER_MODEL), each person's microphone is then
// transcribed on its own, so the transcript says who said what without guessing speakers.
//
// A recording needs the storage (storage.ts), FFmpeg, and the meeting's history session (the database).
// A server that stops mid-recording loses it: at startup its unfinished recordings are marked failed.

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, inArray, lt } from "drizzle-orm";
import type { MediaSource, ParticipantId, RecordingState, RoomId, TranscriptSegment } from "@together/shared";
import type { types } from "mediasoup";

import { config } from "../config.js";
import { db } from "../db/index.js";
import { recordings } from "../db/schema.js";
import { deleteObjects, recordingKey, storageIsUp, uploadFromDisk } from "../storage.js";
import type { Router } from "./sfu.js";

/** Who sent a producer, for the layout and the transcript. */
export type TrackOwner = { participantId: ParticipantId; name: string; source: MediaSource };

type Track = TrackOwner & {
  kind: "audio" | "video";
  file: string;
  /** When its first packet arrived, in seconds from the start of the recording; null until then. */
  start: number | null;
  /** When it stopped, in seconds from the start. */
  end: number | null;
  transport: types.PlainTransport;
  consumer?: types.Consumer;
  ffmpeg?: ChildProcess;
  /** Settles when FFmpeg has finished writing the file. */
  done: Promise<void>;
};

type Recording = {
  /** Null until its row is saved. */
  id: string | null;
  roomId: RoomId;
  sessionId: string;
  router: Router;
  state: RecordingState;
  startedAt: number;
  dir: string;
  tracks: Track[];
  timer?: NodeJS.Timeout;
  stopped: boolean;
};

const active = new Map<RoomId, Recording>();
let ffmpegWorks = false;
let whisperWorks = false;
/** This server's own folder, so servers sharing a disk never touch each other's recordings. */
const baseDir = join(config.recording.dir, config.cluster.serverId.replace(/[^\w.-]/g, "_"));

let stopListener: ((roomId: RoomId) => void) | undefined;

/** Called when the server stops a recording by itself (its longest length, or a failure). */
export function onRecordingStopped(listener: (roomId: RoomId) => void) {
  stopListener = listener;
}

/** Whether this server can record: FFmpeg runs and the storage is up. */
export const recordingAvailable = () => ffmpegWorks && storageIsUp();
export const transcriptionAvailable = () => whisperWorks;

/** The room's recording in progress, as its members are shown it. */
export const recordingOf = (roomId: RoomId): RecordingState | null => active.get(roomId)?.state ?? null;

export function describeRecorder() {
  if (!ffmpegWorks) return `off (FFmpeg at "${config.recording.ffmpegPath}" did not run)`;
  if (!storageIsUp()) return "off (no storage)";
  return `on, transcription ${whisperWorks ? "on" : "off"}`;
}

/** Runs a program to the end; resolves with its exit code and the end of what it printed. */
function run(path: string, args: string[], timeoutMs = 0): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    let output = "";
    let child: ChildProcess;
    try {
      child = spawn(path, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      return resolve({ code: null, output: (error as Error).message });
    }
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-4000);
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const timer = timeoutMs > 0 ? setTimeout(() => child.kill("SIGKILL"), timeoutMs) : undefined;
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, output: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

/**
 * At startup: checks FFmpeg (and whisper.cpp) run, clears what a previous run left on disk, and marks
 * the recordings it left unfinished as failed. Never throws: without FFmpeg, recording is off.
 */
export async function startRecorder(): Promise<void> {
  const ffmpeg = await run(config.recording.ffmpegPath, ["-hide_banner", "-version"], 10000);
  ffmpegWorks = ffmpeg.code === 0;
  const { whisperPath, model } = config.transcription;
  if (ffmpegWorks && whisperPath && model) {
    const modelThere = await stat(model).then(
      (s) => s.isFile(),
      () => false,
    );
    const whisper = modelThere ? await run(whisperPath, ["--help"], 10000) : null;
    whisperWorks = whisper?.code === 0;
    if (!whisperWorks)
      console.warn(
        modelThere
          ? `Transcription is off: "${whisperPath} --help" failed: ${whisper?.output.trim().slice(-300)}`
          : `Transcription is off: no model file at ${model}`,
      );
  }
  await rm(baseDir, { recursive: true, force: true }).catch(() => undefined);
  try {
    const failed = await db
      .update(recordings)
      .set({ status: "failed", endedAt: new Date() })
      .where(
        and(eq(recordings.serverId, config.cluster.serverId), inArray(recordings.status, ["recording", "processing"])),
      )
      .returning({ id: recordings.id });
    if (failed.length > 0)
      console.warn(`Recording: ${failed.length} recording(s) left unfinished by the last run failed`);
    await db
      .update(recordings)
      .set({ transcriptStatus: "failed" })
      .where(and(eq(recordings.serverId, config.cluster.serverId), eq(recordings.transcriptStatus, "pending")));
  } catch (error) {
    console.error("Recording: marking unfinished recordings failed:", (error as Error).message);
  }
}

/** The first port of each pair a track is using. */
const portsInUse = new Set<number>();

/** Two free UDP ports in a row on this machine (RTP, then RTCP), for an FFmpeg process to listen on. */
async function freePortPair(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    // An even port in the dynamic range, below mediasoup's WebRTC ports.
    const port = 20000 + 2 * Math.floor(Math.random() * 9000);
    // Taken by another track whose FFmpeg may not be listening yet.
    if (portsInUse.has(port)) continue;
    portsInUse.add(port);
    const free = await Promise.all([port, port + 1].map(portIsFree));
    if (free.every(Boolean)) return port;
    portsInUse.delete(port);
  }
  throw new Error("No free UDP ports for recording");
}

const portIsFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = createSocket("udp4");
    socket.once("error", () => resolve(false));
    socket.bind(port, "127.0.0.1", () => socket.close(() => resolve(true)));
  });

/** The SDP that tells FFmpeg what is coming to its port. */
function sdpFor(consumer: types.Consumer, port: number): string {
  const codec = consumer.rtpParameters.codecs[0];
  const [, name] = codec.mimeType.split("/");
  const fmtp = Object.entries(codec.parameters ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join(";");
  return [
    "v=0",
    "o=- 0 0 IN IP4 127.0.0.1",
    "s=Together recording",
    "c=IN IP4 127.0.0.1",
    "t=0 0",
    `m=${consumer.kind} ${port} RTP/AVP ${codec.payloadType}`,
    `a=rtpmap:${codec.payloadType} ${name}/${codec.clockRate}${codec.channels ? `/${codec.channels}` : ""}`,
    ...(fmtp ? [`a=fmtp:${codec.payloadType} ${fmtp}`] : []),
    "a=recvonly",
    "",
  ].join("\r\n");
}

/** What the server's copy may use: the router's codecs, without retransmission streams FFmpeg can't use. */
const plainCapabilities = (router: Router): types.RtpCapabilities => ({
  ...router.rtpCapabilities,
  codecs: (router.rtpCapabilities.codecs ?? []).filter((c) => !c.mimeType.toLowerCase().endsWith("/rtx")),
});

const seconds = (recording: Recording) => (Date.now() - recording.startedAt) / 1000;

/** Starts copying one producer to a file, if its room is being recorded. */
export function recordProducer(roomId: RoomId, producer: types.Producer, owner: TrackOwner) {
  const recording = active.get(roomId);
  if (!recording || recording.stopped || producer.closed) return;
  void addTrack(recording, producer, owner).catch((error: unknown) =>
    console.warn("Recording: could not record a track:", (error as Error).message ?? error),
  );
}

async function addTrack(recording: Recording, producer: types.Producer, owner: TrackOwner) {
  const transport = await recording.router.createPlainTransport({
    listenInfo: { protocol: "udp", ip: "127.0.0.1" },
    rtcpMux: false,
    comedia: false,
    // The copy stays on this machine, so there is no connection to adapt to. With this on, mediasoup
    // would wait for reports FFmpeg never sends, take the connection for a bad one, and step cameras
    // down to their smallest size and then to nothing.
    enableBwe: false,
  });
  let finish!: () => void;
  const track: Track = {
    ...owner,
    kind: producer.kind,
    file: join(recording.dir, `${recording.tracks.length}-${owner.source}.mkv`),
    start: null,
    end: null,
    transport,
    done: new Promise((resolve) => (finish = resolve)),
  };
  recording.tracks.push(track);
  // The room's router closed (the meeting ended) or the producer went: the file ends.
  const stopTrack = () => endTrack(recording, track);
  transport.on("routerclose", stopTrack);
  try {
    const port = await freePortPair();
    void track.done.then(() => portsInUse.delete(port));
    await transport.connect({ ip: "127.0.0.1", port, rtcpPort: port + 1 });
    const consumer = await transport.consume({
      producerId: producer.id,
      rtpCapabilities: plainCapabilities(recording.router),
      paused: true,
    });
    track.consumer = consumer;
    consumer.on("producerclose", stopTrack);
    consumer.on("transportclose", stopTrack);
    // When the first packet comes is when the file starts (a muted microphone sends nothing yet).
    await consumer.enableTraceEvent(["rtp"]);
    consumer.on("trace", () => {
      if (track.start !== null) return;
      track.start = seconds(recording);
      void consumer.enableTraceEvent([]).catch(() => undefined);
    });
    const sdp = join(recording.dir, `${recording.tracks.indexOf(track)}.sdp`);
    await writeFile(sdp, sdpFor(consumer, port));
    if (recording.stopped || track.end !== null) throw new Error("stopped meanwhile");
    const ffmpeg = spawn(
      config.recording.ffmpegPath,
      [
        ...["-hide_banner", "-loglevel", "error", "-nostdin"],
        ...["-protocol_whitelist", "file,udp,rtp", "-fflags", "+genpts", "-reorder_queue_size", "500"],
        // Written to disk as it arrives, not kept in memory: FFmpeg cannot be relied on to finish the
        // file (see endTrack), and a quiet microphone may never fill its buffer.
        ...["-i", sdp, "-map", "0", "-c", "copy", "-flush_packets", "1", "-cluster_time_limit", "100"],
        ...["-y", track.file],
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    track.ffmpeg = ffmpeg;
    let errors = "";
    ffmpeg.stderr?.on("data", (chunk: Buffer) => {
      errors = (errors + chunk.toString()).slice(-2000);
    });
    ffmpeg.on("error", (error) => {
      console.warn("Recording: FFmpeg failed to start:", error.message);
      finish();
    });
    ffmpeg.on("close", (code) => {
      if (code !== 0 && code !== 255 && track.end === null)
        console.warn(`Recording: FFmpeg stopped (${code}) for a ${owner.source} track: ${errors.trim()}`);
      endTrack(recording, track);
      finish();
    });
    // Give FFmpeg a moment to listen before the media flows, then ask cameras for a full picture.
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (consumer.closed) return;
    await consumer.resume();
    if (consumer.kind === "video") {
      await consumer.requestKeyFrame();
      setTimeout(() => void (consumer.closed ? undefined : consumer.requestKeyFrame().catch(() => undefined)), 1500);
    }
  } catch (error) {
    endTrack(recording, track);
    finish();
    if ((error as Error).message !== "stopped meanwhile") throw error;
  }
}

/** Ends a track's file: no more media goes to it, and FFmpeg finishes writing it. */
function endTrack(recording: Recording, track: Track) {
  if (track.end !== null) return;
  track.end = seconds(recording);
  if (!track.consumer?.closed) track.consumer?.close();
  if (!track.transport.closed) track.transport.close();
  // FFmpeg only notices SIGINT when another packet comes, and none will, so it is killed soon after.
  // What arrived is already in the file, which can be read without a proper end.
  const ffmpeg = track.ffmpeg;
  if (ffmpeg && ffmpeg.exitCode === null) {
    ffmpeg.kill("SIGINT");
    setTimeout(() => {
      if (ffmpeg.exitCode === null) ffmpeg.kill("SIGKILL");
    }, 500).unref();
  }
}

export type StartResult = "started" | "already" | "unavailable";

/**
 * Starts recording a room. `producers` is asked for after the recording's row is saved, so whatever is
 * being sent then is recorded from the start; anything produced later comes through recordProducer.
 */
export async function startRecording(
  roomId: RoomId,
  router: Router,
  sessionId: string | null,
  by: string,
  producers: () => { producer: types.Producer; owner: TrackOwner }[],
): Promise<StartResult> {
  if (active.has(roomId)) return "already";
  if (!recordingAvailable() || !sessionId || router.closed) return "unavailable";
  const startedAt = Date.now();
  const recording: Recording = {
    id: null,
    roomId,
    sessionId,
    router,
    state: { since: startedAt, by },
    startedAt,
    dir: join(baseDir, randomUUID()),
    tracks: [],
    stopped: false,
  };
  active.set(roomId, recording);
  try {
    await mkdir(recording.dir, { recursive: true });
    const [row] = await db
      .insert(recordings)
      .values({
        sessionId,
        startedByName: by,
        startedAt: new Date(startedAt),
        serverId: config.cluster.serverId,
        transcriptStatus: transcriptionAvailable() ? "pending" : "off",
      })
      .returning({ id: recordings.id });
    recording.id = row.id;
  } catch (error) {
    console.error("Recording: could not start:", (error as Error).message);
    if (active.get(roomId) === recording) active.delete(roomId);
    await rm(recording.dir, { recursive: true, force: true }).catch(() => undefined);
    return "unavailable";
  }
  // The meeting ended while the row was saved: nothing was recorded, so no trace of it stays.
  if (recording.stopped || router.closed) {
    if (active.get(roomId) === recording) active.delete(roomId);
    recording.stopped = true;
    await db
      .delete(recordings)
      .where(eq(recordings.id, recording.id))
      .catch((error: unknown) => console.error("Recording: clearing up failed:", (error as Error).message));
    await rm(recording.dir, { recursive: true, force: true }).catch(() => undefined);
    return "unavailable";
  }
  for (const { producer, owner } of producers()) recordProducer(roomId, producer, owner);
  recording.timer = setTimeout(
    () => {
      if (active.get(roomId) !== recording) return;
      stopRecording(roomId);
      stopListener?.(roomId);
    },
    config.recording.maxMinutes * 60 * 1000,
  );
  recording.timer.unref();
  return "started";
}

/** Stops a room's recording, if it has one; it is made into one video in the background. */
export function stopRecording(roomId: RoomId): boolean {
  const recording = active.get(roomId);
  if (!recording) return false;
  active.delete(roomId);
  recording.stopped = true;
  clearTimeout(recording.timer);
  for (const track of recording.tracks) endTrack(recording, track);
  const duration = seconds(recording);
  // Starting had not finished saving its row: startRecording cleans up.
  if (!recording.id) return true;
  // Saved before the video is made, so "processing" can never overwrite "ready".
  const marked = setStatus(recording.id, { status: "processing", endedAt: new Date() });
  queue = queue
    .then(() => marked)
    .then(() => finish(recording, duration))
    .catch(() => undefined);
  return true;
}

/** Recordings being made into videos, one after another (each uses all the CPU it can get). */
let queue = Promise.resolve();

/** For tests and shutdown: waits until every stopped recording has been processed. */
export const recordingsSettled = () => queue;

const setStatus = (id: string, values: Partial<typeof recordings.$inferInsert>) =>
  db
    .update(recordings)
    .set(values)
    .where(eq(recordings.id, id))
    .returning({ id: recordings.id })
    .then((rows) => rows.length > 0)
    .catch((error: unknown) => {
      console.error("Recording: saving its state failed:", (error as Error).message);
      return false;
    });

/** Makes the tracks into one MP4, uploads it, transcribes it, and deletes the files on disk. */
async function finish(recording: Recording, duration: number) {
  const id = recording.id!;
  try {
    await Promise.all(recording.tracks.map((t) => t.done));
    const tracks = await usableTracks(recording.tracks);
    const output = join(recording.dir, "recording.mp4");
    const result = await run(config.recording.ffmpegPath, composeArgs(tracks, duration, output));
    if (result.code !== 0) throw new Error(`FFmpeg could not make the video: ${result.output.trim().slice(-600)}`);
    const size = await uploadFromDisk(recordingKey(recording.sessionId, id), output, "video/mp4");
    const kept = await setStatus(id, { status: "ready", durationSeconds: Math.round(duration), size });
    // The meeting's history was deleted meanwhile: so goes the video.
    if (!kept) {
      await deleteObjects([recordingKey(recording.sessionId, id)]).catch(() => undefined);
      return;
    }
    if (transcriptionAvailable()) await transcribe(recording, id, tracks);
  } catch (error) {
    console.error("Recording: processing failed:", (error as Error).message);
    await setStatus(id, { status: "failed", ...(transcriptionAvailable() && { transcriptStatus: "failed" }) });
  } finally {
    await rm(recording.dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

type UsableTrack = Track & { start: number; end: number };

/** The tracks that hold something: media arrived, and FFmpeg wrote a file. */
async function usableTracks(tracks: Track[]): Promise<UsableTrack[]> {
  const usable: UsableTrack[] = [];
  for (const track of tracks) {
    if (track.start === null || track.end === null || track.end <= track.start) continue;
    const size = await stat(track.file).then(
      (s) => s.size,
      () => 0,
    );
    if (size > 0) usable.push(track as UsableTrack);
  }
  return usable;
}

/** The picture's size, and its background. */
const WIDTH = 1280;
const HEIGHT = 720;
const BACKGROUND = "0x202124";
const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);

/**
 * Which grid cell each camera goes in. Someone turning their camera back on gets their cell back if it
 * is free; anyone else takes the first free one. So the grid is as large as the most cameras on at
 * once, and someone who left and joined again does not leave an empty cell behind.
 */
function gridCells(cameras: UsableTrack[]) {
  const cellOf = new Map<UsableTrack, number>();
  const last = new Map<ParticipantId, number>();
  /** When each cell's camera ends. */
  const until: number[] = [];
  for (const t of [...cameras].sort((a, b) => a.start - b.start)) {
    const own = last.get(t.participantId);
    let cell = own !== undefined && until[own] <= t.start ? own : until.findIndex((end) => end <= t.start);
    if (cell < 0) cell = until.length;
    until[cell] = t.end;
    cellOf.set(t, cell);
    last.set(t.participantId, cell);
  }
  return { cellOf, count: until.length };
}

/**
 * FFmpeg's arguments for the finished video. Each camera has a cell of a grid (gridCells); a shared screen covers the whole
 * picture while it is shared. Everyone's sound is mixed, each placed at the moment it started.
 */
export function composeArgs(tracks: UsableTrack[], duration: number, output: string): string[] {
  const length = Math.max(1, duration).toFixed(3);
  const inputs: string[] = [];
  const filters: string[] = [`color=c=${BACKGROUND}:s=${WIDTH}x${HEIGHT}:r=25:d=${length}[base]`];
  // A browser changes its picture's size as its connection or load changes. By default FFmpeg would then
  // restart the whole layout, losing everyone's place in time; the scale filter handles it instead.
  for (const t of tracks) inputs.push(...(t.kind === "video" ? ["-reinit_filter", "0"] : []), "-i", t.file);

  const cameras = tracks.filter((t) => t.source === "camera");
  const { cellOf, count } = gridCells(cameras);
  const columns = Math.ceil(Math.sqrt(count)) || 1;
  const rows = Math.ceil(count / columns) || 1;
  const cellW = even(WIDTH / columns);
  const cellH = even(HEIGHT / rows);

  let picture = "base";
  const place = (t: UsableTrack, w: number, h: number, x: number, y: number) => {
    const index = tracks.indexOf(t);
    const label = `v${index}`;
    filters.push(
      `[${index}:v]setpts=PTS-STARTPTS+${t.start.toFixed(3)}/TB,fps=25,` +
        `scale=${w}:${h}:force_original_aspect_ratio=decrease,` +
        `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${BACKGROUND}[${label}]`,
    );
    const next = `o${index}`;
    filters.push(
      `[${picture}][${label}]overlay=${x}:${y}:eof_action=pass:repeatlast=0:` +
        `enable='between(t,${t.start.toFixed(3)},${t.end.toFixed(3)})'[${next}]`,
    );
    picture = next;
  };
  for (const t of cameras) {
    const cell = cellOf.get(t)!;
    const column = cell % columns;
    const row = Math.floor(cell / columns);
    // The last row's cells are centred when it is not full.
    const inRow = row === rows - 1 ? count - row * columns : columns;
    const offset = Math.floor((WIDTH - inRow * cellW) / 2);
    place(t, cellW, cellH, offset + column * cellW, row * cellH);
  }
  for (const t of tracks.filter((t) => t.source === "screen")) place(t, WIDTH, HEIGHT, 0, 0);
  filters.push(`[${picture}]format=yuv420p[video]`);

  const sounds = tracks.filter((t) => t.kind === "audio");
  if (sounds.length === 0) filters.push(`anullsrc=r=48000:cl=stereo,atrim=0:${length}[audio]`);
  else {
    for (const t of sounds) {
      const index = tracks.indexOf(t);
      // Gaps (a muted microphone) become silence, and the sound starts where it started in the meeting.
      filters.push(
        `[${index}:a]aresample=48000:async=1:first_pts=0,` + `adelay=${Math.round(t.start * 1000)}:all=1[a${index}]`,
      );
    }
    filters.push(
      `${sounds.map((t) => `[a${tracks.indexOf(t)}]`).join("")}amix=inputs=${sounds.length}:duration=longest:normalize=0,` +
        `apad,atrim=0:${length}[audio]`,
    );
  }
  return [
    ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y"],
    ...inputs,
    ...["-filter_complex", filters.join(";")],
    ...["-map", "[video]", "-map", "[audio]", "-t", length],
    ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-r", "25"],
    ...["-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", output],
  ];
}

/**
 * Transcribes each person's microphone with whisper.cpp and merges the results in time order. Text
 * whisper marks as non-speech ("[BLANK_AUDIO]", "(music)") is left out.
 */
async function transcribe(recording: Recording, id: string, tracks: UsableTrack[]) {
  const { whisperPath, model, language, threads } = config.transcription;
  const segments: TranscriptSegment[] = [];
  try {
    for (const t of tracks.filter((t) => t.source === "mic")) {
      const index = tracks.indexOf(t);
      const wav = join(recording.dir, `speech-${index}.wav`);
      const converted = await run(config.recording.ffmpegPath, [
        ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", t.file],
        ...["-af", "aresample=16000:async=1:first_pts=0", "-ac", "1", "-c:a", "pcm_s16le", wav],
      ]);
      if (converted.code !== 0) throw new Error(`FFmpeg could not extract speech: ${converted.output.slice(-300)}`);
      const out = join(recording.dir, `speech-${index}`);
      const result = await run(whisperPath!, [
        ...["-m", model!, "-f", wav, "-l", language, "-t", String(threads)],
        ...["-oj", "-of", out, "-np"],
      ]);
      if (result.code !== 0) throw new Error(`whisper.cpp failed: ${result.output.trim().slice(-300)}`);
      segments.push(...parseWhisper(await readFile(`${out}.json`, "utf8"), t.name, t.start));
    }
    segments.sort((a, b) => a.start - b.start);
    await setStatus(id, { transcriptStatus: "ready", transcript: segments });
  } catch (error) {
    console.error("Recording: transcription failed:", (error as Error).message);
    await setStatus(id, { transcriptStatus: "failed" });
  }
}

/** Reads whisper.cpp's JSON output (-oj) into segments, shifted to the meeting's timeline. */
export function parseWhisper(json: string, name: string, offset: number): TranscriptSegment[] {
  const parsed = JSON.parse(json) as {
    transcription?: { offsets?: { from?: number; to?: number }; text?: string }[];
  };
  const round = (n: number) => Math.round(n * 100) / 100;
  return (parsed.transcription ?? []).flatMap((s) => {
    const text = (s.text ?? "").trim();
    if (!text || /^[[(].*[\])]$/.test(text)) return [];
    const from = (s.offsets?.from ?? 0) / 1000;
    const to = (s.offsets?.to ?? 0) / 1000;
    return [{ name, start: round(offset + from), end: round(offset + Math.max(from, to)), text }];
  });
}

/** Recordings that ended over RECORDING_RETENTION_DAYS ago go, their videos first. */
export async function deleteOldRecordings(): Promise<number> {
  const cutoff = new Date(Date.now() - config.recording.retentionDays * 24 * 60 * 60 * 1000);
  const old = await db
    .select({ id: recordings.id, sessionId: recordings.sessionId, status: recordings.status })
    .from(recordings)
    .where(lt(recordings.endedAt, cutoff));
  if (old.length === 0) return 0;
  const stored = old.filter((r) => r.status === "ready");
  if (stored.length > 0) await deleteObjects(stored.map((r) => recordingKey(r.sessionId, r.id)));
  await db.delete(recordings).where(
    inArray(
      recordings.id,
      old.map((r) => r.id),
    ),
  );
  return old.length;
}
