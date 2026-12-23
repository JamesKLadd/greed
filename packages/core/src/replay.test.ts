import { describe, expect, it } from "vitest";
import { getLegalActions } from "./game.js";
import { canToggleLock } from "./turn.js";
import { runMoveStart, runPosition, runReplay, type RunMove } from "./run.js";

function play(seed: number): RunMove[] {
  const moves: RunMove[] = [];
  let at = runPosition(seed, moves, 10);
  while (at.turns < 10) {
    const free = [0, 1, 2, 3, 4].find((i) => canToggleLock(at.state.turn, i));
    if (!at.state.turn.outcome && moves.at(-1) === "ROLL" && moves.length % 4 === 0 && free != null)
      moves.push(`H${free}` as RunMove);
    else {
      const s = runMoveStart(at.state);
      const legal = getLegalActions(s);
      moves.push(legal.canBank && (s.turn.turnScore >= 300 || !legal.canRoll) ? "BANK" : "ROLL");
    }
    at = runPosition(seed, moves, 10);
  }
  return moves;
}

describe("watching a run back", () => {
  it("has a frame for every move, and ends where the run did", () => {
    for (let seed = 1; seed <= 30; seed++) {
      const moves = play(seed);
      const { frames, result } = runReplay(seed, moves, 10);
      expect(frames.map((f) => f.move)).toEqual(moves);
      expect(frames.at(-1)).toMatchObject({ turn: 10, total: result.score });
      expect(frames.filter((f) => f.outcome === "busted")).toHaveLength(result.busts);
      expect(result).toEqual(runPosition(seed, moves, 10).result);
    }
  });

  it("only ever moves the dice that were thrown", () => {
    const { frames } = runReplay(7, play(7), 10);
    frames.forEach((frame, i) => {
      const before = frames[i - 1];
      if (!before) return;
      frame.dice.forEach((face, die) => {
        // A new turn clears the mat, so its first throw is all five.
        if (!frame.thrown.includes(die) && !before.outcome) expect(face).toBe(before.dice[die]);
      });
    });
  });

  it("carries nothing a viewer could not have seen", () => {
    const text = JSON.stringify(runReplay(987654321, play(987654321), 10));
    expect(text).not.toContain("987654321");
    expect(text).not.toMatch(/seed|rng/i);
  });
});
