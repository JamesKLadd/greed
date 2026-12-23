/**
 * Watching a finished challenge run back, and summing up your own.
 *
 * A run is its seed and its moves, so playing one back is the same replay that
 * scored it. What goes out is the board after each move, never the seed.
 *
 * Runs are pruned after a month, but a winner's is kept for good, and kept as
 * the frames themselves rather than the moves: a later change to the rules must
 * not make an old win play out differently from the way it was won.
 */

import {
  DAILY_TURNS,
  WEEKLY_TURNS,
  dailyKey,
  runReplay,
  weekStartMs,
  type ReplayFrame,
  type RunMove,
} from "@greed/core";
import { decodeDecisions, decodeThrows, runRecap, type RunRecap } from "@greed/bots";
import { AccountError } from "./accounts.js";
import { query } from "./db.js";
import { cleanCosmeticId } from "./rooms.js";
import { statsSettled } from "./rollStats.js";

export type ChallengeKind = "daily" | "weekly";

export function challengeKind(raw: string | null): ChallengeKind {
  if (raw === "daily" || raw === "weekly") return raw;
  throw new AccountError(400, "Unknown challenge.", "replay.unavailable");
}

// Table and column names come only from this closed set, never a request.
const RUNS = {
  daily: { table: "daily_runs", period: "day", turns: DAILY_TURNS, finished: "AND r.complete" },
  weekly: { table: "weekly_runs", period: "week", turns: WEEKLY_TURNS, finished: "" },
} as const;

export interface RunReplay {
  username: string;
  /** Their equipped dice, which the replay is thrown with. */
  dice: string;
  score: number;
  frames: ReplayFrame[];
}

/**
 * The frames of a stored run, or null when they cannot be trusted: a seed from
 * before seeds were kept, or a run scored under an older rule, which would play
 * back to a different total from the one on the board.
 */
function framesOf(
  kind: ChallengeKind,
  run: { seed: string; moves: string; score: number },
): ReplayFrame[] | null {
  const seed = Number(run.seed);
  if (!seed || !run.moves) return null;
  const { frames, result } = runReplay(seed, run.moves.split(",") as RunMove[], RUNS[kind].turns);
  return result.complete && result.score === run.score ? frames : null;
}

const unavailable = () =>
  new AccountError(404, "That run can no longer be watched.", "replay.unavailable");

export async function runToWatch(
  viewerId: string,
  kind: ChallengeKind,
  period: string,
  username: string,
): Promise<RunReplay> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(period) || Number.isNaN(Date.parse(period))) throw unavailable();
  const { rows: found } = await query<{ id: string; username: string; dice: string | null }>(
    `SELECT id, username, profile ->> 'dice' AS dice FROM users
      WHERE lower(username) = lower($1) LIMIT 1`,
    [username],
  );
  const player = found[0];
  if (!player) throw unavailable();

  // Today's dailies stay shut until you have played your own, on the same terms
  // as the board they are watched from.
  if (kind === "daily" && period >= dailyKey() && player.id !== viewerId) {
    const { rowCount } = await query(
      `SELECT 1 FROM daily_completions WHERE user_id = $1 AND day = $2`,
      [viewerId, period],
    );
    if (!rowCount) throw new AccountError(403, "Play today's daily first.", "replay.locked");
  }

  const reply = (score: number, frames: ReplayFrame[]): RunReplay => ({
    username: player.username,
    dice: cleanCosmeticId(player.dice, "ivory"),
    score,
    frames,
  });
  const { rows: kept } = await query<{ score: number; frames: ReplayFrame[] }>(
    `SELECT score, frames FROM winner_replays WHERE kind = $1 AND period = $2 AND user_id = $3`,
    [kind, period, player.id],
  );
  if (kept[0]) return reply(kept[0].score, kept[0].frames);

  const { table, period: column, finished } = RUNS[kind];
  const { rows } = await query<{ seed: string; moves: string; score: number }>(
    `SELECT r.seed, r.moves, r.score FROM ${table} r
      WHERE r.user_id = $1 AND r.${column} = $2 ${finished}`,
    [player.id, period],
  );
  const frames = rows[0] && framesOf(kind, rows[0]);
  if (!frames) throw unavailable();
  return reply(rows[0].score, frames);
}

/**
 * Keep the winning run of every closed day and week that still has one.
 * Called before the retention sweep deletes them; see `prune`.
 */
export async function preserveWinnerReplays(kind: ChallengeKind): Promise<void> {
  const { table, period, finished } = RUNS[kind];
  const { rows } = await query<{
    period: string;
    user_id: string;
    seed: string;
    moves: string;
    score: number;
  }>(
    `SELECT w.period::text AS period, w.user_id, r.seed, r.moves, r.score
       FROM challenge_wins w
       JOIN ${table} r ON r.user_id = w.user_id AND r.${period} = w.period ${finished}
      WHERE w.kind = $1 AND NOT EXISTS (
        SELECT 1 FROM winner_replays k WHERE k.kind = w.kind AND k.period = w.period)`,
    [kind],
  );
  for (const row of rows) {
    const frames = framesOf(kind, row);
    if (!frames) continue;
    await query(
      `INSERT INTO winner_replays (kind, period, user_id, score, frames)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [kind, row.period, row.user_id, row.score, JSON.stringify(frames)],
    );
  }
}

/** SQL for "can this period's winner be watched?", for the Past winners lists. */
export function watchableSql(kind: ChallengeKind, period: string, userId: string): string {
  const { table, period: column, finished } = RUNS[kind];
  return `(EXISTS (SELECT 1 FROM winner_replays v
                    WHERE v.kind = '${kind}' AND v.period = ${period} AND v.user_id = ${userId})
        OR EXISTS (SELECT 1 FROM ${table} r
                    WHERE r.user_id = ${userId} AND r.${column} = ${period} AND r.seed <> 0 ${finished}))`;
}

/**
 * The recap of the run this player has just finished: today's daily, or their
 * latest attempt at this week's weekly, best or not.
 *
 * Its own request, never part of the move that ends a run: it would be work
 * done only for a turn-10 bust, and that wait gives the bust away. The run is
 * filed a moment after that move is answered, so what is still being written is
 * waited for.
 */
export async function latestRecap(userId: string, kind: ChallengeKind): Promise<RunRecap | null> {
  await statsSettled();
  const since = kind === "weekly" ? new Date(weekStartMs()) : null;
  const { rows } = await query<{
    score: number;
    best_turn: number;
    throws: string;
    decisions: string;
    hot_dice: number | null;
  }>(
    kind === "weekly"
      ? `SELECT score, best_turn, throws, decisions, hot_dice FROM roll_games
          WHERE user_id = $1 AND mode = 'weekly' AND finished AND played_at >= $2
          ORDER BY played_at DESC LIMIT 1`
      : `SELECT score, best_turn, throws, decisions, hot_dice FROM roll_games
          WHERE user_id = $1 AND mode = 'daily' AND finished AND key = $2`,
    [userId, since ?? `daily:${userId}:${dailyKey()}`],
  );
  const row = rows[0];
  if (!row) return null;
  const throws = decodeThrows(row.throws);
  if (throws.length === 0) return null;
  return runRecap({
    score: row.score,
    bestTurn: row.best_turn,
    hotDice: row.hot_dice ?? undefined,
    throws,
    decisions: decodeDecisions(row.decisions),
  });
}
