import { describe, expect, it } from "vitest";
import { runReplay, type RunMove } from "@greed/core";
import { framePoints, holdMs, REPLAY_SPEEDS, tumbleMs, turnStarts } from "./replayPace.js";

/** Rolls once and banks, or throws until it busts, turn about. */
function frames() {
  const moves: RunMove[] = [];
  let run = runReplay(7, moves, 10);
  while (!run.result.complete) {
    const turn = run.frames.at(-1);
    const fresh = !turn || turn.outcome !== null;
    moves.push(fresh || turn.turn % 2 === 0 ? "ROLL" : "BANK");
    run = runReplay(7, moves, 10);
  }
  return run;
}

describe("pacing a watched run", () => {
  const { frames: all, result } = frames();

  it("finds the first throw of every turn", () => {
    const starts = turnStarts(all);
    expect(starts).toHaveLength(10);
    starts.forEach((s, i) => {
      expect(all[s].turn).toBe(i + 1);
      expect(all[s].move).toBe("ROLL");
    });
  });

  it("banks what each turn put away, adding up to the score", () => {
    const banked = all.flatMap((f, i) => (f.outcome === "banked" ? [framePoints(all, i)] : []));
    expect(banked.reduce((a, b) => a + b, 0)).toBe(result.score);
  });

  it("says what a throw paid, and never that a turn started with the last one's points", () => {
    turnStarts(all).forEach((s) => {
      if (!all[s].outcome) expect(framePoints(all, s)).toBe(all[s].atRisk);
    });
  });

  it("plays twice as fast at 2x, and dwells on a bust at any speed", () => {
    const bust = all.find((f) => f.outcome === "busted")!;
    const roll = all.find((f) => f.move === "ROLL" && !f.outcome && !f.hot && !f.hand)!;
    expect(tumbleMs(1) / tumbleMs(2)).toBe(2);
    for (const s of REPLAY_SPEEDS) expect(holdMs(bust, s)).toBeGreaterThan(holdMs(roll, s));
  });
});
