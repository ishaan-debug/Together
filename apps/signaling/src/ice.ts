// STUN/TURN settings for browsers, with TURN credentials made per connection.
//
// coturn runs with --use-auth-secret (the "TURN REST API" scheme): it accepts a username of the form
// "<expiry unix time>:<anything>" whose password is base64(HMAC-SHA1(secret, username)). The server
// shares the secret with coturn, so it can issue credentials without coturn storing any users, and
// the secret itself never reaches a browser.

import { createHmac } from "node:crypto";
import type { IceServer, RtcConfig } from "@together/shared";

export type IceConfig = {
  stunUrls: readonly string[];
  turnUrls: readonly string[];
  turnSecret: string;
  turnCredentialTtlSeconds: number;
  transportPolicy: "all" | "relay";
};

export function turnCredentials(secret: string, ttlSeconds: number, label: string, now = Date.now()) {
  const username = `${Math.floor(now / 1000) + ttlSeconds}:${label}`;
  const credential = createHmac("sha1", secret).update(username).digest("base64");
  return { username, credential };
}

/** The STUN and TURN servers one connection should use. `label` ends up in coturn's logs. */
export function rtcConfigFor(ice: IceConfig, label: string): RtcConfig {
  const iceServers: IceServer[] = [];
  if (ice.stunUrls.length > 0) iceServers.push({ urls: [...ice.stunUrls] });
  if (ice.turnUrls.length > 0) {
    iceServers.push({
      urls: [...ice.turnUrls],
      ...turnCredentials(ice.turnSecret, ice.turnCredentialTtlSeconds, label),
    });
  }
  return { iceServers, iceTransportPolicy: ice.transportPolicy };
}
