/**
 * A finished challenge run, summed up for the player who just played it.
 *
 * Built from the throws and choices the server files for every run, with the
 * same luck score and the same decision model the Statistics page uses, so the
 * two can never tell a player different things about one run.
 */

import { CLOSE_CALL, luckScore, luckVariance, throwChances, throwEvents } from "./throwStats.js";
import type { DecisionRecord, RollGame, ThrowRecord } from "./throwStats.js";

/** A throw worth pointing at. */
export interface RecapThrow {
  turn: number;
  held: string;
  faces: string;
  /** What it paid; 0 for a bust. */
  gain: number;
  /** What was riding on it, which is what a bust cost. */
  atRisk: number;
  bust: boolean;
  /** How often those dice do at least this well (luckiest) or this badly (unluckiest). */
  chance: number;
}

export interface RecapTurn {
  outcome: "banked" | "busted";
  /** Banked, or lost to the bust. */
  points: number;
}

/** How kind the dice were, and how well the choices were made: judged apart. */
export type RecapLuck = "good" | "even" | "bad";
export type RecapPlay = "sharp" | "solid" | "loose";

export interface RunRecap {
  score: number;
  bestTurn: number;
  busts: number;
  superBusts: number;
  hotDice: number;
  turns: RecapTurn[];
  luckiest: RecapThrow | null;
  unluckiest: RecapThrow | null;
  luck: RecapLuck;
  play: RecapPlay;
}

/**
 * Where "even" ends, in standard deviations of a run's own throws. Kind and
 * cruel each come up in a little over a quarter of runs. This is a remark about
 * one run, not a claim about anyone's dice, so it needs far less than the
 * two-deviation bar the Statistics page holds its verdict to.
 */
const LUCK_EDGE = 0.6;

/**
 * Points of expectation given away over a run, by choices worse than the other
 * one. Set against simulated runs: perfect play gives away nothing, always
 * banking at 200 is usually sharp or solid, and holding out for 500 every turn,
 * or never throwing twice, is loose nearly every time.
 */
const SHARP = 80;
const LOOSE = 350;

export function decisionCost(decisions: readonly DecisionRecord[]): number {
  let cost = 0;
  for (const d of decisions) {
    const lost = d.choice === "roll" ? -d.edge : d.edge;
    if (lost > CLOSE_CALL) cost += lost;
  }
  return cost;
}

function moment(r: ThrowRecord, side: "orBetter" | "orWorse"): RecapThrow {
  return {
    turn: r.turn,
    held: r.held,
    faces: r.faces,
    gain: r.gain,
    atRisk: r.atRisk,
    bust: throwEvents(r).bust,
    chance: throwChances(r)[side],
  };
}

export function runRecap(
  game: Pick<RollGame, "score" | "bestTurn" | "throws" | "decisions"> & {
    /** The engine's count, where it was kept; the throws alone can miss by one. */
    hotDice?: number;
  },
): RunRecap {
  const turns: RecapTurn[] = [];
  let superBusts = 0;
  let hotDice = 0;
  let luck = 0;
  let variance = 0;
  let best: { r: ThrowRecord; luck: number } | null = null;
  let worst: { r: ThrowRecord; luck: number } | null = null;
  for (const r of game.throws) {
    const { bust, dice } = throwEvents(r);
    const score = luckScore(r);
    luck += score;
    variance += luckVariance(r.held);
    if (throwChances(r).hot) hotDice += 1;
    if (bust) {
      turns[r.turn - 1] = { outcome: "busted", points: r.atRisk };
      if (dice === 5) superBusts += 1;
    }
    // Between two throws equally rare, the one that mattered more.
    if (!best || score > best.luck || (score === best.luck && r.gain > best.r.gain))
      best = { r, luck: score };
    if (!worst || score < worst.luck || (score === worst.luck && r.atRisk > worst.r.atRisk))
      worst = { r, luck: score };
  }
  for (const d of game.decisions) {
    if (d.choice === "bank") turns[d.turn - 1] = { outcome: "banked", points: d.atRisk };
  }
  // A bank with nothing else to do (every die held by hand) was no choice, so
  // it is not among the decisions. Its turn is what the last throw left it at;
  // or, being the only one missing, exactly what the others leave of the score.
  const known = turns.reduce((sum, x) => sum + (x?.outcome === "banked" ? x.points : 0), 0);
  const last = new Map(game.throws.map((r) => [r.turn, r]));
  const missing = [...last.values()].filter((r) => !turns[r.turn - 1]);
  for (const r of missing) {
    const points = missing.length === 1 ? game.score - known : r.atRisk + r.gain;
    turns[r.turn - 1] = { outcome: "banked", points: Math.max(0, points) };
  }
  const z = variance > 0 ? luck / Math.sqrt(variance) : 0;
  const cost = decisionCost(game.decisions);
  return {
    score: game.score,
    bestTurn: game.bestTurn,
    busts: turns.filter((t) => t?.outcome === "busted").length,
    superBusts,
    hotDice: game.hotDice ?? hotDice,
    turns: turns.filter(Boolean),
    luckiest: best && moment(best.r, "orBetter"),
    unluckiest: worst && moment(worst.r, "orWorse"),
    luck: z > LUCK_EDGE ? "good" : z < -LUCK_EDGE ? "bad" : "even",
    play: cost <= SHARP ? "sharp" : cost <= LOOSE ? "solid" : "loose",
  };
}
