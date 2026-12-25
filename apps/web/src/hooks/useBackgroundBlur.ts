import { useEffect, useMemo, useRef, useState } from "react";

import { canBlur, createBlur, type BlurProcessor } from "@/lib/backgroundBlur";

const STORAGE_KEY = "together.backgroundBlur";

export type BlurStatus = "off" | "starting" | "on" | "failed";

/**
 * The camera and microphone as the call should use them: with blur on, the camera's track is replaced
 * by a blurred one (the microphone is untouched). `raw` is the camera and microphone from useLocalMedia;
 * `videoEnabled` is whether the camera is on, mirrored onto the blurred track. The choice is
 * remembered in this browser.
 */
export function useBackgroundBlur(raw: MediaStream | null, videoEnabled: boolean) {
  // Remembered in this browser. (Nothing that depends on it is drawn until the camera is on.)
  const [wanted, setWanted] = useState(
    () => typeof window !== "undefined" && localStorage.getItem(STORAGE_KEY) === "on",
  );
  const [processor, setProcessor] = useState<BlurProcessor | null>(null);
  const [failed, setFailed] = useState(false);
  const processorRef = useRef<BlurProcessor | null>(null);
  const supported = canBlur();

  const rawVideo = raw?.getVideoTracks()[0] ?? null;

  // Start when wanted and there is a camera; stop when not wanted.
  const active = wanted && supported && rawVideo !== null;
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    createBlur(rawVideo!).then(
      (p) => {
        if (cancelled) return p.stop();
        processorRef.current = p;
        setProcessor(p);
      },
      (error: unknown) => {
        console.warn("Background blur is not available:", error);
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
      processorRef.current?.stop();
      processorRef.current = null;
      setProcessor(null);
    };
    // A switched camera is passed to the running processor below, not by restarting it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // Another camera chosen while blurring: blur that one.
  useEffect(() => {
    if (processor && rawVideo) processor.setSource(rawVideo);
  }, [processor, rawVideo]);

  // Camera off is the track's `enabled` flag (see useLocalMedia): the blurred track follows it.
  useEffect(() => {
    const current = processorRef.current;
    if (current) current.track.enabled = videoEnabled;
  }, [processor, videoEnabled]);

  const stream = useMemo(() => {
    if (!raw || !processor) return raw;
    return new MediaStream([processor.track, ...raw.getAudioTracks()]);
  }, [raw, processor]);

  const setBlur = (on: boolean) => {
    setWanted(on);
    // Turning it on again tries again.
    setFailed(false);
    localStorage.setItem(STORAGE_KEY, on ? "on" : "off");
  };

  const status: BlurStatus = !wanted ? "off" : failed ? "failed" : processor ? "on" : "starting";
  return { stream, blur: wanted, setBlur, blurStatus: status, canBlur: supported };
}
