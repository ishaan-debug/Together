// A one-to-one call over the browser's own RTCPeerConnection (replaces simple-peer).
//
// Signalling is "non-trickle": each side waits until it has gathered its network candidates and
// then sends one complete offer or answer through the server.
//
// When the network path breaks (Wi-Fi to mobile data, a relay restarting), the call is repaired in
// place with an ICE restart: the initiator sends a new offer in the same session, which finds a new
// path without rebuilding the call. Only if nothing works for a while does the call end.

import { isSignalData, type RtcConfig, type SignalData } from "@together/shared";

// Gathering normally finishes in well under a second; if a STUN server never answers,
// send what has been gathered rather than leave the call hanging.
const ICE_GATHERING_TIMEOUT_MS = 5000;

// Direct and relayed connections normally come up within a few seconds. Without any working route
// (no TURN, or TURN unreachable) the browser would wait forever, so give up after this long.
const CONNECT_TIMEOUT_MS = 20000;
// "disconnected" often clears up by itself within a second or two; only then start repairing.
const DISCONNECT_GRACE_MS = 3000;
// While repairing, the initiator tries a fresh ICE restart this often…
const RESTART_INTERVAL_MS = 5000;
// …and the call ends if it is not back within this long.
const RECOVERY_TIMEOUT_MS = 30000;

const UNREADABLE_SETUP = "The other person's call setup could not be read.";
const NO_ROUTE = "Couldn't connect to the other person. A firewall or network may be blocking the call.";
const CONNECTION_LOST = "The connection to the other person was lost and could not be restored.";

/** "reconnecting": the call was up, the network path broke, and it is being repaired. */
export type PeerState = "connecting" | "connected" | "reconnecting";

export type PeerOptions = {
  /** True for the caller, who makes the offers (also when repairing); false for the person answering. */
  initiator: boolean;
  /** The call's name; the answering side takes it from the offer. A new one is made for the initiator. */
  session?: string;
  /** Local camera and microphone to send. */
  stream: MediaStream;
  /** STUN/TURN servers and policy, as sent by the signaling server when joining a room. */
  rtc: RtcConfig;
  /** A complete offer or answer to pass to the other side through the server. */
  onSignal: (signal: SignalData) => void;
  /** The other side's camera and microphone. */
  onStream: (stream: MediaStream) => void;
  onStateChange?: (state: PeerState) => void;
  /** Called at most once; the connection is closed by then. */
  onError: (error: Error) => void;
};

export type Peer = {
  readonly session: string;
  /** Apply the other side's offer or answer, as received from the server. */
  signal: (data: unknown) => void;
  /**
   * Use fresh STUN/TURN settings (e.g. after reconnecting to the server, with new TURN credentials)
   * and, if the call is down, try to repair it now rather than at the next scheduled attempt.
   */
  refresh: (rtc: RtcConfig) => void;
  /**
   * Send a different camera or microphone track (after a device switch) without reconnecting.
   * Tracks that are already being sent are ignored.
   */
  replaceTracks: (stream: MediaStream) => void;
  /** Close the connection. Safe to call more than once; no callbacks run afterwards. */
  destroy: () => void;
};

export function createPeer({
  initiator,
  session = crypto.randomUUID(),
  stream,
  rtc,
  onSignal,
  onStream,
  onStateChange,
  onError,
}: PeerOptions): Peer {
  const pc = new RTCPeerConnection({ iceServers: rtc.iceServers, iceTransportPolicy: rtc.iceTransportPolicy });
  let closed = false;
  let everConnected = false;
  let state: PeerState = "connecting";
  let remoteStream: MediaStream | null = null;
  const timers = {
    connect: setTimeout(() => fail(new Error(NO_ROUTE)), CONNECT_TIMEOUT_MS) as
      ReturnType<typeof setTimeout> | undefined,
    disconnect: undefined as ReturnType<typeof setTimeout> | undefined,
    recovery: undefined as ReturnType<typeof setTimeout> | undefined,
    restart: undefined as ReturnType<typeof setInterval> | undefined,
  };

  const clearTimers = () => {
    clearTimeout(timers.connect);
    clearTimeout(timers.disconnect);
    clearTimeout(timers.recovery);
    clearInterval(timers.restart);
    timers.connect = timers.disconnect = timers.recovery = timers.restart = undefined;
  };

  const destroy = () => {
    if (closed) return;
    closed = true;
    clearTimers();
    pc.close();
  };

  const fail = (error: unknown) => {
    if (closed) return;
    destroy();
    onError(error instanceof Error ? error : new Error(String(error)));
  };

  const setState = (next: PeerState) => {
    if (next === state || closed) return;
    state = next;
    onStateChange?.(next);
  };

  // Swaps the browser's technical message for one a user can read; the original stays in `cause`.
  const explain = (message: string) => (cause: unknown) => {
    throw new Error(message, { cause });
  };

  // Every async step goes through here so no WebRTC failure becomes an unhandled rejection.
  const run = (step: () => Promise<void>) => {
    step().catch(fail);
  };

  for (const track of stream.getTracks()) pc.addTrack(track, stream);

  // The other side's tracks are known as soon as the call is set up, but nothing plays until the
  // connection is up; hold the stream back until then so the page keeps saying "Connecting…".
  pc.ontrack = (event) => {
    remoteStream = event.streams[0] ?? new MediaStream([event.track]);
    if (everConnected && !closed) onStream(remoteStream);
  };

  const iceGathered = () =>
    new Promise<void>((resolve) => {
      if (pc.iceGatheringState === "complete") return resolve();
      const done = () => {
        if (pc.iceGatheringState !== "complete" && !timedOut) return;
        clearTimeout(timer);
        pc.removeEventListener("icegatheringstatechange", done);
        resolve();
      };
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        done();
      }, ICE_GATHERING_TIMEOUT_MS);
      pc.addEventListener("icegatheringstatechange", done);
    });

  // Creates our offer or answer (whichever the current state calls for) and sends it once complete.
  const sendLocalDescription = async () => {
    await pc.setLocalDescription().catch(explain("Your browser could not set up the call."));
    await iceGathered();
    if (closed) return;
    const { type, sdp } = pc.localDescription!;
    onSignal({ type: type as SignalData["type"], sdp });
  };

  /** Initiator only: a new offer in the same session that looks for a new network path. */
  const restartIce = () => {
    if (!initiator || closed || pc.connectionState === "connected") return;
    run(async () => {
      // An earlier restart offer may never have been answered (the other side was away): withdraw it.
      if (pc.signalingState === "have-local-offer") await pc.setLocalDescription({ type: "rollback" });
      pc.restartIce();
      await sendLocalDescription();
    });
  };

  const startRecovery = () => {
    if (closed || timers.recovery) return;
    setState("reconnecting");
    timers.recovery = setTimeout(() => fail(new Error(CONNECTION_LOST)), RECOVERY_TIMEOUT_MS);
    // The answering side waits for the initiator's restart offers.
    if (initiator) {
      restartIce();
      timers.restart = setInterval(restartIce, RESTART_INTERVAL_MS);
    }
  };

  pc.onconnectionstatechange = () => {
    switch (pc.connectionState) {
      case "connected":
        clearTimers();
        if (!everConnected) {
          everConnected = true;
          if (remoteStream && !closed) onStream(remoteStream);
        }
        setState("connected");
        break;
      case "disconnected":
        if (!everConnected) break;
        setState("reconnecting");
        clearTimeout(timers.disconnect);
        timers.disconnect = setTimeout(startRecovery, DISCONNECT_GRACE_MS);
        break;
      case "failed":
        // Before the first connection the connect timeout decides; afterwards, try to repair.
        if (everConnected) startRecovery();
        else fail(new Error(NO_ROUTE));
        break;
    }
  };

  if (initiator) run(sendLocalDescription);

  return {
    session,
    signal(data) {
      if (closed) return;
      if (!isSignalData(data)) return fail(new Error(UNREADABLE_SETUP, { cause: data }));
      const expected = initiator ? "answer" : "offer";
      if (data.type !== expected)
        return fail(new Error(UNREADABLE_SETUP, { cause: `expected an ${expected}, got an ${data.type}` }));
      // An answer only fits while our offer is waiting; anything else is a stale duplicate.
      if (data.type === "answer" && pc.signalingState !== "have-local-offer") return;
      run(async () => {
        await pc.setRemoteDescription(data).catch(explain(UNREADABLE_SETUP));
        if (data.type === "offer") await sendLocalDescription();
      });
    },
    refresh(next) {
      if (closed) return;
      pc.setConfiguration({
        ...pc.getConfiguration(),
        iceServers: next.iceServers,
        iceTransportPolicy: next.iceTransportPolicy,
      });
      if (timers.recovery) restartIce();
    },
    replaceTracks(newStream) {
      if (closed) return;
      for (const track of newStream.getTracks()) {
        const sender = pc
          .getSenders()
          .find((s) => s.track?.kind === track.kind || (!s.track && kindOf(s) === track.kind));
        if (!sender || sender.track === track) continue;
        sender
          .replaceTrack(track)
          .catch((e: unknown) => console.warn(`Could not switch the ${track.kind} being sent`, e));
      }
    },
    destroy,
  };

  // A sender whose track was removed still belongs to an audio or video slot in the call.
  function kindOf(sender: RTCRtpSender) {
    return pc.getTransceivers().find((t) => t.sender === sender)?.receiver.track.kind;
  }
}
