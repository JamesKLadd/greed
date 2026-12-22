import { query } from "./db.js";

// Table and column names come only from this closed set, never a request.
const SOURCES = {
  daily: { runs: "daily_runs", scores: "daily_scores", period: "day", finished: "AND complete" },
  weekly: { runs: "weekly_runs", scores: "weekly_scores", period: "week", finished: "" },
} as const;

type ChallengeKind = keyof typeof SOURCES;

/**
 * The all-time score upsert, reading its rows from `source`.
 *
 * Text rather than a call, so the move that ends a run can carry it INSIDE the
 * statement that writes the run. As a query of its own it was another round
 * trip in front of a reply whose slowness gives the result away (see `settle`
 * in weekly.ts). `source` is always a name from this code, never a request.
 */
export function scoreUpsertSql(kind: ChallengeKind, source: string, where = ""): string {
  const { scores, period } = SOURCES[kind];
  return `INSERT INTO ${scores} (user_id, ${period}, score, best_turn)
       SELECT user_id, ${period}, score, best_turn FROM ${source}
        WHERE score > 0 ${where}
     ON CONFLICT (user_id, ${period}) DO UPDATE
       SET score = EXCLUDED.score, best_turn = EXCLUDED.best_turn
       WHERE EXCLUDED.score > ${scores}.score
          OR (EXCLUDED.score = ${scores}.score
              AND (${scores}.best_turn IS NULL OR EXCLUDED.best_turn > ${scores}.best_turn))`;
}

/** Backfill surviving results before replay cleanup, including older servers' writes. */
export async function preserveChallengeScores(kind: ChallengeKind): Promise<void> {
  const { runs, finished } = SOURCES[kind];
  await query(scoreUpsertSql(kind, runs, finished));
  if (kind === "weekly") {
    // Some known winning scores already outlived their replay. Keep those too,
    // without inventing the best-turn tiebreak that the winner archive lacks.
    await query(
      `INSERT INTO weekly_scores (user_id, week, score, best_turn)
         SELECT user_id, week, score, NULL FROM weekly_champions WHERE score > 0
       ON CONFLICT (user_id, week) DO NOTHING`,
    );
  }
}
