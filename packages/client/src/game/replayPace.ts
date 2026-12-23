import type { ReplayFrame } from "@greed/core";
import { ROLL_ANIM_MS } from "./pacing.js";

/** How a watched run is paced. Kept apart from the screen so it can be tested. */

export const REPLAY_SPEEDS = [1, 2, 4] as const;
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number];

/** How long the dice are in the air; at 4x there is no time to see them tumble. */
export function tumbleMs(speed: ReplaySpeed): number {
  return speed === 4 ? 0 : ROLL_ANIM_MS / speed;
}

/** How long a move stays on screen: longest where there is something to take in. */
export function holdMs(frame: ReplayFrame, speed: ReplaySpeed): number {
  const ms =
    frame.outcome === "busted"
      ? 1500
      : frame.outcome === "banked"
        ? 1100
        : frame.hand || frame.hot
          ? 1300
          : frame.move === "ROLL"
            ? 850
            : 450;
  return ms / speed;
}

/** Where each turn begins, as an index into the frames. */
export function turnStarts(frames: readonly ReplayFrame[]): number[] {
  return frames.flatMap((f, i) => (i === 0 || frames[i - 1].turn !== f.turn ? [i] : []));
}

/** What the last move changed: the points a throw added, or a bank put away. */
export function framePoints(frames: readonly ReplayFrame[], at: number): number {
  const frame = frames[at];
  const before = at > 0 ? frames[at - 1] : null;
  if (frame.outcome === "banked") return frame.total - (before?.total ?? 0);
  if (frame.outcome === "busted") return frame.atRisk;
  return frame.atRisk - (before && before.turn === frame.turn ? before.atRisk : 0);
}
