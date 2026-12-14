import { useCallback, useEffect, useRef, useState } from "react";

export type MediaErrorKind = "insecure" | "denied" | "not-found" | "in-use" | "unknown";

export type DeviceKind = "videoinput" | "audioinput" | "audiooutput";

/** The device chosen for each kind; "" means the browser's default. */
export type DeviceChoice = Record<DeviceKind, string>;

export type LocalMedia = {
  /** Replaced by a new stream object whenever a track changes (device switch, unplugged device). */
  stream: MediaStream | null;
  /** "requesting" until the browser answers; "stopped" after stop(), e.g. when leaving a call. */
  status: "requesting" | "ready" | "error" | "stopped";
  error: { kind: MediaErrorKind; message: string } | null;
  /** Ask for the camera again, e.g. after the user changes the site permission. */
  retry: () => void;
  /** Turn the camera and microphone off. */
  stop: () => void;

  /** False while muted. The microphone stays open, so unmuting is instant. */
  audioEnabled: boolean;
  /** False while the camera is off; the other side then sees black. */
  videoEnabled: boolean;
  setAudioEnabled: (enabled: boolean) => void;
  setVideoEnabled: (enabled: boolean) => void;

  /** Cameras, microphones and speakers the browser reports. Names appear once access is granted. */
  devices: Record<DeviceKind, MediaDeviceInfo[]>;
  /** The chosen devices, remembered in this browser. */
  selected: DeviceChoice;
  /** Switch a device. Cameras and microphones are swapped into the live stream without a reconnect. */
  selectDevice: (kind: DeviceKind, deviceId: string) => void;
  /** Speakers can only be chosen in some browsers (Chrome, Edge, Firefox). */
  canChooseSpeaker: boolean;
};

const STORAGE_KEY = "together.devices";
const NO_DEVICES: LocalMedia["devices"] = { videoinput: [], audioinput: [], audiooutput: [] };
const DEFAULT_CHOICE: DeviceChoice = { videoinput: "", audioinput: "", audiooutput: "" };

class InsecureContextError extends Error {}

const isBrowser = () => typeof window !== "undefined";

const KINDS: DeviceKind[] = ["videoinput", "audioinput", "audiooutput"];

/**
 * A remembered device. Browsers may give the same device a new ID later (Chrome without a saved
 * site permission, Firefox per session), so its name is kept too and used when the ID is unknown.
 */
type Remembered = Record<DeviceKind, { id: string; label: string }>;
const NOTHING_REMEMBERED: Remembered = {
  videoinput: { id: "", label: "" },
  audioinput: { id: "", label: "" },
  audiooutput: { id: "", label: "" },
};

// Storage can be unavailable (private windows, blocked site data); device choices are only a convenience.
function loadRemembered(): Remembered {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, unknown>;
    const pick = (kind: DeviceKind) => {
      const entry = saved[kind] as { id?: unknown; label?: unknown } | undefined;
      const text = (v: unknown) => (typeof v === "string" ? v : "");
      return { id: text(entry?.id), label: text(entry?.label) };
    };
    return { videoinput: pick("videoinput"), audioinput: pick("audioinput"), audiooutput: pick("audiooutput") };
  } catch {
    return NOTHING_REMEMBERED;
  }
}

function saveRemembered(remembered: Remembered) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(remembered));
  } catch {
    // Not saved; the choice still applies until the page closes.
  }
}

const idsOf = (remembered: Remembered): DeviceChoice => ({
  videoinput: remembered.videoinput.id,
  audioinput: remembered.audioinput.id,
  audiooutput: remembered.audiooutput.id,
});

/** Today's IDs for the remembered devices, found by ID or else by name; "" where neither matches. */
async function currentIds(remembered: Remembered): Promise<DeviceChoice> {
  const list = await navigator.mediaDevices.enumerateDevices().catch(() => [] as MediaDeviceInfo[]);
  const find = (kind: DeviceKind) => {
    const { id, label } = remembered[kind];
    const ofKind = list.filter((d) => d.kind === kind);
    return (
      (ofKind.find((d) => id && d.deviceId === id) ?? ofKind.find((d) => label && d.label === label))?.deviceId ?? ""
    );
  };
  return { videoinput: find("videoinput"), audioinput: find("audioinput"), audiooutput: find("audiooutput") };
}

const exactly = (deviceId: string): MediaTrackConstraints | true =>
  deviceId ? { deviceId: { exact: deviceId } } : true;

/**
 * The camera at up to 720p and 30 frames a second, if it can: the call sends it in three sizes
 * (simulcast, 180p to 720p), so the largest tiles can be sharp. A camera that can't simply gives less.
 */
const CAMERA: MediaTrackConstraints = {
  width: { ideal: 1280 },
  height: { ideal: 720 },
  frameRate: { ideal: 30, max: 30 },
};

/** The camera, a particular one if chosen. */
const camera = (deviceId: string): MediaTrackConstraints =>
  deviceId ? { ...CAMERA, deviceId: { exact: deviceId } } : CAMERA;

/** True when the request failed only because a remembered device is no longer there. */
const isMissingDevice = (e: unknown) =>
  e instanceof DOMException && (e.name === "OverconstrainedError" || e.name === "NotFoundError");

async function requestMedia(remembered: Remembered): Promise<{ stream: MediaStream; ids: DeviceChoice }> {
  // Browsers only expose getUserMedia on HTTPS pages and on localhost.
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw new InsecureContextError();
  const md = navigator.mediaDevices;
  const ids = KINDS.some((k) => remembered[k].id || remembered[k].label)
    ? await currentIds(remembered)
    : DEFAULT_CHOICE;
  // Chrome ignores a merely preferred ("ideal") device, so ask for the remembered ones exactly…
  if (ids.videoinput || ids.audioinput) {
    try {
      const stream = await md.getUserMedia({ video: camera(ids.videoinput), audio: exactly(ids.audioinput) });
      return { stream, ids };
    } catch (e) {
      if (!isMissingDevice(e)) throw e;
      // …and if one has been removed, fall back to the defaults below.
    }
  }
  return {
    stream: await md.getUserMedia({ video: CAMERA, audio: true }),
    ids: { ...DEFAULT_CHOICE, audiooutput: ids.audiooutput },
  };
}

function describe(e: unknown): NonNullable<LocalMedia["error"]> {
  if (e instanceof InsecureContextError) {
    return {
      kind: "insecure",
      message: "Camera access needs a secure page. Open the app over HTTPS, or on localhost on this computer.",
    };
  }
  const name = e instanceof DOMException ? e.name : "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return {
        kind: "denied",
        message: "Camera and microphone access is blocked. Allow it in your browser's site settings, then try again.",
      };
    case "NotFoundError":
    case "OverconstrainedError":
      return { kind: "not-found", message: "No camera or microphone was found. Connect one, then try again." };
    case "NotReadableError":
    case "AbortError":
      return {
        kind: "in-use",
        message: "Your camera or microphone is in use by another app. Close it, then try again.",
      };
    default:
      return { kind: "unknown", message: "Your camera could not be started. Try again." };
  }
}

function stopTracks(stream: MediaStream | null) {
  stream?.getTracks().forEach((track) => track.stop());
}

const trackKind = (kind: "videoinput" | "audioinput") => (kind === "videoinput" ? "video" : "audio");

/** The local camera and microphone, requested once on mount and released on unmount. */
export function useLocalMedia(): LocalMedia {
  const [state, setState] = useState<Pick<LocalMedia, "stream" | "status" | "error">>({
    stream: null,
    status: "requesting",
    error: null,
  });
  const [audioEnabled, setAudioState] = useState(true);
  const [videoEnabled, setVideoState] = useState(true);
  const [devices, setDevices] = useState(NO_DEVICES);
  // The provider is also rendered on the server, where there is no storage or media; none of these
  // values appear in the server-rendered page, so reading them in the browser's first render is safe.
  const [remembered] = useState<Remembered>(() => (isBrowser() ? loadRemembered() : NOTHING_REMEMBERED));
  const [selected, setSelected] = useState<DeviceChoice>(() => idsOf(remembered));
  const [canChooseSpeaker] = useState(() => isBrowser() && "setSinkId" in HTMLMediaElement.prototype);

  const streamRef = useRef<MediaStream | null>(null);
  const selectedRef = useRef(selected);
  const rememberedRef = useRef(remembered);
  const devicesRef = useRef(devices);
  const enabledRef = useRef({ audio: true, video: true });
  // Each request gets a number; an answer to an outdated request is discarded (and its camera released).
  const attempt = useRef(0);

  const refreshDevices = useCallback(() => {
    navigator.mediaDevices?.enumerateDevices?.().then(
      (list) => {
        const byKind = (kind: DeviceKind) => list.filter((d) => d.kind === kind && d.deviceId);
        devicesRef.current = {
          videoinput: byKind("videoinput"),
          audioinput: byKind("audioinput"),
          audiooutput: byKind("audiooutput"),
        };
        setDevices(devicesRef.current);
      },
      () => setDevices(NO_DEVICES),
    );
  }, []);

  /** Publishes the current tracks as a new stream object, so everything showing or sending it updates. */
  const publish = useCallback((tracks: MediaStreamTrack[]) => {
    const stream = new MediaStream(tracks);
    streamRef.current = stream;
    setState({ stream, status: "ready", error: null });
  }, []);

  // Swaps one track for another in the live stream, keeping mute/camera-off as it was.
  const replaceTrack = useCallback(
    (track: MediaStreamTrack) => {
      const current = streamRef.current;
      if (!current) return track.stop();
      track.enabled = enabledRef.current[track.kind as "audio" | "video"];
      const others = current.getTracks().filter((t) => t.kind !== track.kind);
      current.getTracks().forEach((t) => t.kind === track.kind && t.stop());
      publish([...others, track]);
      watchTrack(track);
    },
    // watchTrack is defined below and only reads refs; listing it would create a cycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [publish],
  );

  /** Gets a new track of one kind, e.g. after a device switch or when the old device was unplugged. */
  const acquire = useCallback(
    (kind: "videoinput" | "audioinput", deviceId: string) => {
      const id = attempt.current;
      const constraints = kind === "videoinput" ? camera(deviceId) : exactly(deviceId);
      return navigator.mediaDevices.getUserMedia({ [trackKind(kind)]: constraints }).then((s) => {
        const [track] = s.getTracks();
        // The camera was stopped or restarted meanwhile: this track is no longer wanted.
        if (id !== attempt.current || !streamRef.current) return track.stop();
        replaceTrack(track);
      });
    },
    [replaceTrack],
  );

  // A device that disappears (unplugged headset, closed laptop lid) ends its track; fall back to the default.
  function watchTrack(track: MediaStreamTrack) {
    track.addEventListener("ended", () => {
      if (!streamRef.current?.getTracks().includes(track)) return;
      const kind = track.kind === "video" ? "videoinput" : "audioinput";
      acquire(kind, "").catch((e: unknown) => console.warn(`No ${track.kind} device to fall back to`, e));
    });
  }

  const start = useCallback(() => {
    const id = ++attempt.current;
    requestMedia(rememberedRef.current).then(
      ({ stream, ids }) => {
        if (id !== attempt.current) return stopTracks(stream);
        selectedRef.current = ids;
        setSelected(ids);
        for (const track of stream.getTracks()) {
          track.enabled = enabledRef.current[track.kind as "audio" | "video"];
          watchTrack(track);
        }
        publish(stream.getTracks());
        refreshDevices(); // names are only visible once access is granted
      },
      (e: unknown) => {
        if (id !== attempt.current) return;
        setState({ stream: null, status: "error", error: describe(e) });
      },
    );
    // watchTrack only reads refs and stable callbacks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [publish, refreshDevices]);

  const release = useCallback(() => {
    attempt.current++;
    stopTracks(streamRef.current);
    streamRef.current = null;
  }, []);

  useEffect(() => {
    start();
    const md = navigator.mediaDevices;
    md?.addEventListener?.("devicechange", refreshDevices);
    return () => {
      md?.removeEventListener?.("devicechange", refreshDevices);
      release();
    };
  }, [start, release, refreshDevices]);

  const retry = useCallback(() => {
    release();
    setState({ stream: null, status: "requesting", error: null });
    start();
  }, [release, start]);

  const stop = useCallback(() => {
    release();
    setState({ stream: null, status: "stopped", error: null });
  }, [release]);

  const setEnabled = useCallback((kind: "audio" | "video", enabled: boolean) => {
    enabledRef.current[kind] = enabled;
    streamRef.current?.getTracks().forEach((t) => t.kind === kind && (t.enabled = enabled));
    (kind === "audio" ? setAudioState : setVideoState)(enabled);
  }, []);
  const setAudioEnabled = useCallback((on: boolean) => setEnabled("audio", on), [setEnabled]);
  const setVideoEnabled = useCallback((on: boolean) => setEnabled("video", on), [setEnabled]);

  const selectDevice = useCallback(
    (kind: DeviceKind, deviceId: string) => {
      const previous = selectedRef.current;
      const choose = (choice: DeviceChoice) => {
        selectedRef.current = choice;
        setSelected(choice);
        const label = (id: string, k: DeviceKind) => devicesRef.current[k].find((d) => d.deviceId === id)?.label ?? "";
        const next = { ...rememberedRef.current };
        for (const k of KINDS) {
          // Keep the remembered name if this device is not in today's list (e.g. remembered, then default).
          next[k] = { id: choice[k], label: label(choice[k], k) || (choice[k] === next[k].id ? next[k].label : "") };
        }
        rememberedRef.current = next;
        saveRemembered(next);
      };
      choose({ ...previous, [kind]: deviceId });
      // Speakers are applied by whatever plays the other person's audio; inputs are swapped here.
      if (kind === "audiooutput" || !streamRef.current) return;
      acquire(kind, deviceId).catch((e: unknown) => {
        console.warn(`Could not switch ${kind}`, e);
        choose(previous);
      });
    },
    [acquire],
  );

  return {
    ...state,
    retry,
    stop,
    audioEnabled,
    videoEnabled,
    setAudioEnabled,
    setVideoEnabled,
    devices,
    selected,
    selectDevice,
    canChooseSpeaker,
  };
}
