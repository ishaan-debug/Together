// How well someone's connection carries the call (Participant.network), from mediasoup's own scores:
// each producer has a score for how well its media arrives from them (their upload), and each consumer
// one for how well the server's copy reaches them (their download), from 0 (unusable) to 10 (perfect),
// worked out from packet loss and retransmissions. The server measures this itself, so a page cannot
// claim a better or worse connection than it has.

import type { NetworkQuality } from "@together/shared";

import type { MemberMedia } from "./handlers.js";

/**
 * Someone's connection score, 0–10: the worse of their upload (their weakest producer, taking the best
 * layer of each, since a simulcast camera's top layer may be dropped on purpose) and their download (the
 * average over what they receive). Null when nothing is flowing to judge by.
 */
export function connectionScore(media: MemberMedia): number | null {
  // Paused media (a muted microphone, video switched off) sends nothing, so its score says nothing.
  const up = [...media.producers.values()]
    .filter((p) => !p.closed && !p.paused && p.score.length > 0)
    .map((p) => Math.max(...p.score.map((s) => s.score)));
  const down = [...media.consumers.values()]
    .filter((c) => !c.closed && !c.paused && !c.producerPaused)
    .map((c) => c.score.score);
  const scores = [...up];
  if (down.length > 0) scores.push(down.reduce((sum, s) => sum + s, 0) / down.length);
  return scores.length > 0 ? Math.min(...scores) : null;
}

export function qualityOf(score: number): NetworkQuality {
  return score >= 7 ? "good" : score >= 4 ? "weak" : "poor";
}
