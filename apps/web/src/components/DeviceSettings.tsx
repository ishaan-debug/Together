"use client";

import { useEffect, useId } from "react";
import { X } from "@phosphor-icons/react";

import { useSocketContext } from "@/contexts/SocketContext";
import type { DeviceKind } from "@/hooks/useLocalMedia";
import classes from "@/styles/components/deviceSettings.module.scss";
import panel from "@/styles/components/panel.module.scss";

const LABELS: Record<DeviceKind, { title: string; fallback: string }> = {
  videoinput: { title: "Camera", fallback: "Camera" },
  audioinput: { title: "Microphone", fallback: "Microphone" },
  audiooutput: { title: "Speaker", fallback: "Speaker" },
};

/** Choose the camera, microphone and (where the browser allows it) speaker used in the call. */
const DeviceSettings = ({ onClose }: { onClose: () => void }) => {
  const { media, audioOnly, setAudioOnly, blur, setBlur, blurStatus, canBlur } = useSocketContext();
  // The devices themselves, not the blurred copy the call sends.
  const stream = media.stream;
  const { devices, selected, selectDevice, canChooseSpeaker } = media;
  const id = useId();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // For cameras and microphones, show the device actually in use, which is the default until one is chosen.
  const inUse = (kind: "videoinput" | "audioinput") => {
    const track = stream?.getTracks().find((t) => t.kind === (kind === "videoinput" ? "video" : "audio"));
    return track?.getSettings().deviceId ?? selected[kind];
  };

  const field = (kind: DeviceKind) => {
    const list = devices[kind].filter((d) => kind !== "audiooutput" || d.deviceId !== "default");
    const value = kind === "audiooutput" ? selected.audiooutput : inUse(kind);
    return (
      <div className={classes.field} key={kind}>
        <label htmlFor={`${id}-${kind}`}>{LABELS[kind].title}</label>
        <select id={`${id}-${kind}`} value={value} onChange={(e) => selectDevice(kind, e.target.value)}>
          {kind === "audiooutput" && <option value="">System default</option>}
          {list.length === 0 && kind !== "audiooutput" && (
            <option value={value}>No {LABELS[kind].fallback.toLowerCase()} found</option>
          )}
          {list.map((d, i) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || `${LABELS[kind].fallback} ${i + 1}`}
            </option>
          ))}
        </select>
      </div>
    );
  };

  return (
    <div id="device-settings" className={panel.panel} role="dialog" aria-label="Device settings">
      <div className={panel.header}>
        <h2>Settings</h2>
        <button className={panel.close} aria-label="Close settings" onClick={onClose}>
          <X weight="bold" />
        </button>
      </div>
      {field("videoinput")}
      {field("audioinput")}
      {canChooseSpeaker && field("audiooutput")}
      {canBlur && (
        <label className={classes.toggle}>
          <input type="checkbox" checked={blur} onChange={(e) => setBlur(e.target.checked)} data-testid="blur" />
          <span>
            Blur my background
            <small>
              {blurStatus === "starting"
                ? "Starting…"
                : blurStatus === "failed"
                  ? "Background blur couldn't start on this device. Your camera is shown as it is."
                  : "Done on this device: your unblurred video never leaves it."}
            </small>
          </span>
        </label>
      )}
      <label className={classes.toggle}>
        <input
          type="checkbox"
          checked={audioOnly}
          onChange={(e) => setAudioOnly(e.target.checked)}
          data-testid="audio-only"
        />
        <span>
          Audio only
          <small>
            Don&apos;t receive anyone&apos;s camera, to save data on a weak connection. You still hear everyone and see
            shared screens.
          </small>
        </span>
      </label>
    </div>
  );
};

export default DeviceSettings;
