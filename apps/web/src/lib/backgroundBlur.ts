// Background blur (roadmap 3.4): a camera track in, a track out with the person sharp and everything
// behind them blurred. Runs entirely in the browser with MediaPipe's selfie segmentation, loaded from
// this site (public/mediapipe, copied from node_modules by scripts/copy-mediapipe.mjs).
//
// Each camera frame goes to the model, which returns a mask of where the person is. The frame is drawn
// onto a canvas through the mask (the person), and a blurred copy behind it (the background); the
// canvas's own track is what the call sends and what you see of yourself.
//
// Frames are paced by a timer in a Web Worker: timers on the page itself slow to once a second when
// the tab is in the background, which would freeze your video for everyone else.

import type { Results, SelfieSegmentation } from "@mediapipe/selfie_segmentation";

const ASSETS = "/mediapipe";
const FPS = 30;
/** How strongly the background is blurred, in CSS pixels at 720p (scaled for smaller cameras). */
const BLUR_PX = 14;

export type BlurProcessor = {
  /** The blurred video. Its `enabled` flag is the caller's (camera off). */
  readonly track: MediaStreamTrack;
  /** Use another camera (after a device switch); the output track stays the same. */
  setSource: (track: MediaStreamTrack) => void;
  /** Stop processing and end the output track. */
  stop: () => void;
};

/** Whether this browser can blur at all (it needs a canvas it can turn into a track). */
export const canBlur = () =>
  typeof window !== "undefined" &&
  typeof HTMLCanvasElement !== "undefined" &&
  "captureStream" in HTMLCanvasElement.prototype &&
  typeof Worker !== "undefined";

declare global {
  interface Window {
    SelfieSegmentation?: typeof SelfieSegmentation;
  }
}

let loading: Promise<typeof SelfieSegmentation> | null = null;

/** Loads MediaPipe's script once (it defines window.SelfieSegmentation). */
function loadSegmentation(): Promise<typeof SelfieSegmentation> {
  loading ??= new Promise<typeof SelfieSegmentation>((resolve, reject) => {
    if (window.SelfieSegmentation) return resolve(window.SelfieSegmentation);
    const script = document.createElement("script");
    script.src = `${ASSETS}/selfie_segmentation.js`;
    script.async = true;
    script.onload = () =>
      window.SelfieSegmentation ? resolve(window.SelfieSegmentation) : reject(new Error("MediaPipe did not load"));
    script.onerror = () => reject(new Error("Could not load the background blur model"));
    document.head.append(script);
  }).catch((error: unknown) => {
    // Let a later attempt try again.
    loading = null;
    throw error;
  });
  return loading!;
}

/** A timer that keeps ticking in a background tab. */
function workerTicker(fps: number, tick: () => void): () => void {
  const code = `setInterval(() => postMessage(0), ${Math.round(1000 / fps)});`;
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  const worker = new Worker(url);
  worker.onmessage = tick;
  return () => {
    worker.terminate();
    URL.revokeObjectURL(url);
  };
}

/** Starts blurring a camera track. Rejects if the model can't be loaded or run here. */
export async function createBlur(source: MediaStreamTrack): Promise<BlurProcessor> {
  const Segmentation = await loadSegmentation();
  const segmenter = new Segmentation({ locateFile: (file) => `${ASSETS}/${file}` });
  // The "landscape" model: lighter, made for video calls.
  segmenter.setOptions({ modelSelection: 1 });
  await segmenter.initialize();

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No 2D canvas");

  const setSource = (track: MediaStreamTrack) => {
    const { width = 1280, height = 720 } = track.getSettings();
    canvas.width = width;
    canvas.height = height;
    video.srcObject = new MediaStream([track]);
    void video.play().catch(() => {});
  };
  setSource(source);

  segmenter.onResults((results: Results) => {
    const { width, height } = canvas;
    ctx.save();
    ctx.clearRect(0, 0, width, height);
    // The person: the frame where the mask is.
    ctx.drawImage(results.segmentationMask, 0, 0, width, height);
    ctx.globalCompositeOperation = "source-in";
    ctx.drawImage(results.image, 0, 0, width, height);
    // Everything else: a blurred copy, behind.
    ctx.globalCompositeOperation = "destination-over";
    ctx.filter = `blur(${Math.max(4, Math.round((BLUR_PX * height) / 720))}px)`;
    ctx.drawImage(results.image, 0, 0, width, height);
    ctx.restore();
  });

  let busy = false;
  let stopped = false;
  const stopTicker = workerTicker(FPS, () => {
    // One frame at a time: a slow computer drops frames rather than queueing them.
    if (busy || stopped || video.readyState < 2) return;
    busy = true;
    segmenter
      .send({ image: video })
      .catch((error: unknown) => console.warn("Background blur skipped a frame:", error))
      .finally(() => {
        busy = false;
      });
  });

  const [track] = canvas.captureStream(FPS).getVideoTracks();
  // Moving people, not text: keep the frame rate up when bandwidth is short.
  track.contentHint = "motion";

  return {
    track,
    setSource,
    stop() {
      if (stopped) return;
      stopped = true;
      stopTicker();
      track.stop();
      video.srcObject = null;
      void segmenter.close().catch(() => {});
    },
  };
}
