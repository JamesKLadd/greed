import { describe, expect, it } from "vitest";
import {
  RUN_PLAYER_ID,
  canToggleLock,
  getLegalActions,
  runMoveStart,
  runPosition,
  type GameState,
  type RunMove,
} from "@greed/core";
import { rollEdge } from "./strategies.js";
import { ThrowCollector, rollGameFromState, type RollGame } from "./throwStats.js";
import { runRecap } from "./recap.js";

/** A whole run played by a rule, taking dice back now and then as players do. */
function play(seed: number, bank: (s: GameState) => boolean, holds = false) {
  const moves: RunMove[] = [];
  let at = runPosition(seed, moves, 10);
  while (at.turns < 10) {
    const s = runMoveStart(at.state);
    if (holds && !at.state.turn.outcome && moves.at(-1) === "ROLL" && moves.length % 3 === 0) {
      const die = [0, 1, 2, 3, 4].find((i) => canToggleLock(at.state.turn, i));
      if (die !== undefined) {
        moves.push(`H${die}` as RunMove);
        at = runPosition(seed, moves, 10);
        continue;
      }
    }
    const legal = getLegalActions(s);
    moves.push(legal.canBank && (bank(s) || !legal.canRoll) ? "BANK" : "ROLL");
    at = runPosition(seed, moves, 10);
  }
  const watch = new ThrowCollector([RUN_PLAYER_ID]);
  const { state, result } = runPosition(seed, moves, 10, (a, b) => watch.observe(a, b));
  const game = rollGameFromState(
    "weekly",
    state,
    RUN_PLAYER_ID,
    watch.throwsFor(RUN_PLAYER_ID),
    new Date(),
    { decisions: watch.decisionsFor(RUN_PLAYER_ID) },
  );
  return { game, result };
}

describe("a run's recap", () => {
  it("counts what the engine counted, whatever the player held", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const { game, result } = play(seed, (s) => s.turn.turnScore >= 250, true);
      const recap = runRecap({ ...game, hotDice: result.hotDice });
      expect(recap, `seed ${seed}`).toMatchObject({
        score: result.score,
        bestTurn: result.bestTurn,
        busts: result.busts,
        superBusts: result.superBusts,
        hotDice: result.hotDice,
      });
      expect(recap.turns).toHaveLength(10);
      const banked = recap.turns.filter((t) => t.outcome === "banked");
      expect(banked.reduce((sum, t) => sum + t.points, 0)).toBe(result.score);
    }
  });

  it("points at the rarest throws, with their odds in plain terms", () => {
    const throws: RollGame["throws"] = [
      { turn: 1, throw: 1, held: "", faces: "12346", atRisk: 0, gain: 100, expectedGain: 203 },
      { turn: 1, throw: 2, held: "1", faces: "4444", atRisk: 100, gain: 400, expectedGain: 137 },
      { turn: 2, throw: 1, held: "", faces: "23446", atRisk: 0, gain: 0, expectedGain: 203 },
      { turn: 3, throw: 1, held: "", faces: "11111", atRisk: 0, gain: 1000, expectedGain: 203 },
      { turn: 3, throw: 2, held: "", faces: "22334", atRisk: 1000, gain: 0, expectedGain: 203 },
    ];
    const recap = runRecap({ score: 500, bestTurn: 500, throws, decisions: [] });
    expect(recap.luckiest).toMatchObject({ turn: 3, faces: "11111", gain: 1000 });
    expect(recap.luckiest!.chance).toBeLessThan(0.001);
    // Two super busts are equally rare; the one that cost something is shown.
    expect(recap.unluckiest).toMatchObject({ turn: 3, bust: true, atRisk: 1000 });
    expect(recap.unluckiest!.chance).toBeCloseTo(0.0772, 3);
    expect(recap.superBusts).toBe(2);
  });

  it("judges the choices, not how they turned out", () => {
    const perfect = Array.from({ length: 12 }, (_, i) =>
      runRecap(play(i + 1, (s) => rollEdge(s.turn) <= 0).game),
    );
    expect(perfect.every((r) => r.play === "sharp")).toBe(true);
    // The same good calls met kind dice and cruel ones.
    expect(new Set(perfect.map((r) => r.luck)).size).toBeGreaterThan(1);
    const timid = Array.from({ length: 12 }, (_, i) => runRecap(play(i + 1, () => true).game));
    expect(timid.filter((r) => r.play === "loose").length).toBeGreaterThan(8);
  });
});
