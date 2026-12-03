import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DAILY_TURNS, dailyKey, runPosition, weekStartMs, type RunMove } from "@greed/core";
import { ROLL_DATA_DAYS, ThrowCollector, encodeThrows, rollGameFromState } from "@greed/bots";
import { getPool, migrate, prune, query } from "./db.js";
import { playDailyMove, startDailyRun } from "./daily.js";
import { playWeeklyMove, startWeeklyRun } from "./weekly.js";
import {
  backfillDailyRolls,
  isStatsAdmin,
  recordLocalGame,
  migrateRollStats,
  rollActivity,
  rollExport,
  rollSummary,
  snapshotStatsAdmins,
  statsSettled,
  statsWindow,
} from "./rollStats.js";

/** A finished run's moves, the simple way: roll twice, bank, repeat. */
const PLAY: RunMove[] = Array.from(
  { length: 60 },
  () => ["ROLL", "ROLL", "BANK"] as RunMove[],
).flat();

// Explicit opt-in and a disposable schema: never touch a live application's data.
describe.skipIf(!process.env.CHALLENGE_TEST_DATABASE_URL)("roll statistics (Postgres)", () => {
  const schema = `roll_stats_test_${randomUUID().replaceAll("-", "")}`;
  const james = randomUUID();
  const jimmy = randomUUID();
  const player = randomUUID();
  let admin: pg.Pool;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env.CHALLENGE_TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.CHALLENGE_TEST_DATABASE_URL!);
    url.searchParams.set("options", `-c search_path=${schema} -c statement_timeout=5000`);
    vi.stubEnv("DATABASE_URL", url.toString());
    await migrate();
  });

  beforeEach(async () => {
    // A finished run files its statistics in the background; let it land first.
    await statsSettled();
    await query("TRUNCATE users CASCADE");
    // Keyed by game, not by account, so it outlives the users it came from.
    await query("TRUNCATE dice_audit");
    await query(
      `INSERT INTO users (id, email, username, password_hash)
       VALUES ($1, 'james@test.invalid', 'James', 'unused'),
              ($2, 'jimmy@test.invalid', 'Jimmy', 'unused'),
              ($3, 'player@test.invalid', 'Player', 'unused')`,
      [james, jimmy, player],
    );
  });

  afterAll(async () => {
    await getPool().end();
    vi.unstubAllEnvs();
    if (admin) {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });

  /** Statistics are filed after the commit, off the reply's path. */
  async function rowsFor(userId: string, mode: string, expected: number) {
    for (let i = 0; i < 50; i++) {
      const { rows } = await query<{ key: string; throws: string; tally: Record<string, number> }>(
        `SELECT key, throws, tally FROM roll_games WHERE user_id = $1 AND mode = $2`,
        [userId, mode],
      );
      if (rows.length >= expected) return rows;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`expected ${expected} ${mode} row(s) for ${userId}`);
  }

  async function playToTheEnd(move: (m: RunMove) => Promise<{ complete: boolean }>) {
    for (let i = 0; i < 400; i++) {
      for (const m of ["ROLL", "BANK"] as RunMove[]) {
        try {
          if ((await move(m)).complete) return;
          break;
        } catch (err) {
          if ((err as { code?: string }).code !== "move.illegal") throw err;
        }
      }
    }
    throw new Error("run never finished");
  }

  it("grants the all-players view to the named accounts as they stand, by id", async () => {
    await snapshotStatsAdmins(["James", "Jimmy"]);
    expect(await isStatsAdmin(james)).toBe(true);
    expect(await isStatsAdmin(jimmy)).toBe(true);
    expect(await isStatsAdmin(player)).toBe(false);
    // A later account that takes a freed name is a player, not the owner.
    await query(`DELETE FROM users WHERE id = $1`, [jimmy]);
    const impostor = randomUUID();
    await query(
      `INSERT INTO users (id, email, username, password_hash)
       VALUES ($1, 'new@test.invalid', 'Jimmy', 'unused')`,
      [impostor],
    );
    expect(await isStatsAdmin(impostor)).toBe(false);
  });

  it("files a finished daily run, every throw, once", async () => {
    await startDailyRun(player);
    await playToTheEnd((m) => playDailyMove(player, m));
    const [row] = await rowsFor(player, "daily", 1);
    expect(row.key).toBe(`daily:${player}:${dailyKey()}`);
    const { rows } = await query<{ moves: string; seed: string }>(
      `SELECT moves, seed FROM daily_runs WHERE user_id = $1`,
      [player],
    );
    const replay = runPosition(
      Number(rows[0].seed),
      rows[0].moves.split(",") as RunMove[],
      DAILY_TURNS,
    );
    const rolls = replay.state.log.filter((e) => e.type === "roll").length;
    expect(JSON.parse(row.throws)).toHaveLength(rolls);
    expect(row.tally.throws).toBe(rolls);
    expect(row.tally.b5).toBe(replay.result.superBusts);
  });

  it("files EVERY weekly attempt, not just the best", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      await startWeeklyRun(player);
      await playToTheEnd((m) => playWeeklyMove(player, m));
    }
    const rows = await rowsFor(player, "weekly", 2);
    expect(new Set(rows.map((r) => r.key)).size).toBe(2);
  });

  function localGame(playedAt = new Date()) {
    const collector = new ThrowCollector(["you"]);
    const pos = runPosition(77, PLAY, DAILY_TURNS, (b, a) => collector.observe(b, a));
    const game = rollGameFromState(
      "local",
      pos.state,
      "you",
      collector.throwsFor("you"),
      playedAt,
      { decisions: collector.decisionsFor("you") },
    );
    return {
      ...game,
      won: true,
      goal: 3000,
      players: 2,
      throws: JSON.parse(encodeThrows(game.throws)),
    };
  }

  it("takes an uploaded solo game once, however often it is sent", async () => {
    const id = randomUUID();
    await recordLocalGame(player, { id, game: localGame() });
    await recordLocalGame(player, { id, game: localGame() });
    expect(await rowsFor(player, "local", 1)).toHaveLength(1);
    await expect(
      recordLocalGame(player, { id: randomUUID(), game: { nonsense: true } }),
    ).rejects.toMatchObject({
      code: "stats.invalid",
    });
  });

  it("summarises one player, or everyone combined", async () => {
    await recordLocalGame(player, { id: randomUUID(), game: localGame() });
    await recordLocalGame(james, { id: randomUUID(), game: localGame() });
    const mine = await rollSummary("games", player);
    const everyone = await rollSummary("local", null);
    expect(mine.tally.games).toBe(1);
    expect(mine.series).toHaveLength(1);
    expect(everyone.tally.games).toBe(2);
    expect(everyone.playerCount).toBe(2);
    expect(everyone.tally.throws).toBe(2 * mine.tally.throws);
    expect(everyone.series[0].games).toBe(2);
    // Online games are not local ones.
    expect((await rollSummary("online", null)).tally.games).toBe(0);
  });

  it("exports CSV: a player's own, and everyone's under pseudonyms", async () => {
    await recordLocalGame(player, { id: randomUUID(), game: localGame() });
    await recordLocalGame(james, { id: randomUUID(), game: localGame() });
    const mine = (await rollExport("games", "games", player)).trim().split("\n");
    expect(mine).toHaveLength(2);
    expect(mine[0].startsWith("played_at,mode,finished,score")).toBe(true);
    const all = await rollExport("local", "throws", null);
    expect(all.startsWith("player,")).toBe(true);
    expect(all).not.toContain("James");
    expect(all).not.toContain(james);
    expect(all).toMatch(/^P-[0-9a-f]{8},/m);
  });

  it(`keeps ${ROLL_DATA_DAYS} days and lets older data go`, async () => {
    const day = 86_400_000;
    await recordLocalGame(player, { id: randomUUID(), game: localGame() });
    // Written straight in: an upload that old is refused at the door.
    await query(
      `INSERT INTO roll_games (key, user_id, mode, played_at, score, turns, banks, busts,
                               banked_points, lost_points, best_turn, tally, throws)
       VALUES ('old', $1, 'local', $2, 0, 0, 0, 0, 0, 0, 0, '{}', '[]'),
              ('recent', $1, 'local', $3, 0, 0, 0, 0, 0, 0, 0, '{}', '[]')`,
      [
        player,
        new Date(Date.now() - (ROLL_DATA_DAYS + 1) * day),
        new Date(Date.now() - (ROLL_DATA_DAYS - 1) * day),
      ],
    );
    await prune();
    const { rows } = await query<{ key: string }>(
      `SELECT key FROM roll_games WHERE key IN ('old', 'recent')`,
    );
    expect(rows.map((r) => r.key)).toEqual(["recent"]);
  });

  it("backfills daily runs already on record, skipping ones that cannot be replayed", async () => {
    const day = dailyKey();
    await query(
      `INSERT INTO daily_runs (user_id, day, score, turns, banks, busts, hot_dice, best_turn, moves, seed, complete)
       VALUES ($1, $3, 0, 10, 0, 0, 0, 0, $4, 12345, true),
              ($2, $3, 0, 10, 0, 0, 0, 0, $4, 0, true)`,
      [player, james, day, PLAY.join(",")],
    );
    await backfillDailyRolls(DAILY_TURNS);
    await backfillDailyRolls(DAILY_TURNS); // twice: still one row
    expect(await rowsFor(player, "daily", 1)).toHaveLength(1);
    const { rows } = await query(`SELECT 1 FROM roll_games WHERE user_id = $1`, [james]);
    expect(rows).toHaveLength(0);
  });

  it("stores each run's decisions and its dice for the fairness audit", async () => {
    await startDailyRun(player);
    await playToTheEnd((m) => playDailyMove(player, m));
    const [row] = await rowsFor(player, "daily", 1);
    expect(row.tally.dec).toBeGreaterThan(0);
    const { rows } = await query<{ n: number }>(
      `SELECT (f1 + f2 + f3 + f4 + f5 + f6)::int AS n FROM dice_audit WHERE key = $1`,
      [row.key],
    );
    expect(rows[0].n).toBe(row.tally.dice);
  });

  it("counts an unfinished game's throws but keeps it out of scores", async () => {
    const left = { ...localGame(new Date(Date.now() - 60_000)), finished: false, won: null };
    await recordLocalGame(player, { id: randomUUID(), game: localGame() });
    await recordLocalGame(player, { id: randomUUID(), game: left });
    const t = (await rollSummary("local", player)).tally;
    expect(t.games).toBe(2);
    expect(t.finished).toBe(1);
    expect(t.decided).toBe(1);
    const series = (await rollSummary("local", player)).series;
    // Oldest first: the unfinished one was a minute earlier.
    expect(series.map((p) => p.score === null)).toEqual([true, false]);
  });

  it("files a solo game's whole table for the audit, bots included", async () => {
    await recordLocalGame(player, {
      id: randomUUID(),
      game: localGame(),
      faces: [100, 99, 101, 98, 102, 100],
    });
    const all = await rollSummary("local", null);
    expect(all.audit?.counts).toEqual([100, 99, 101, 98, 102, 100]);
    expect(all.audit!.p).toBeGreaterThan(0.9);
    // Nonsense counts are dropped; the game is still filed.
    await recordLocalGame(player, { id: randomUUID(), game: localGame(), faces: [1, 2] });
    expect((await rollSummary("local", player)).tally.games).toBe(2);
  });

  it("narrows to a window of days", async () => {
    const day = 86_400_000;
    await recordLocalGame(player, { id: randomUUID(), game: localGame() });
    // Yesterday on the calendar, but 30 hours ago: outside the last 24 hours.
    await recordLocalGame(player, {
      id: randomUUID(),
      game: localGame(new Date(Date.now() - 1.25 * day)),
    });
    await recordLocalGame(player, {
      id: randomUUID(),
      game: localGame(new Date(Date.now() - 20 * day)),
    });
    await recordLocalGame(player, {
      id: randomUUID(),
      game: localGame(new Date(Date.now() - 50 * day)),
    });
    expect(statsWindow("1")).toBe(1);
    expect((await rollSummary("local", player, 1)).tally.games).toBe(1);
    expect((await rollSummary("local", player, 7)).tally.games).toBe(2);
    expect((await rollSummary("local", player, 30)).tally.games).toBe(3);
    expect((await rollSummary("local", player, 100)).tally.games).toBe(4);
    const csv = await rollExport("local", "games", player, 30);
    expect(csv.trim().split("\n")).toHaveLength(4);
  });

  it("narrows to this challenge week, since Monday midnight in Chicago", async () => {
    const start = weekStartMs();
    await recordLocalGame(player, { id: randomUUID(), game: localGame() });
    await recordLocalGame(player, { id: randomUUID(), game: localGame(new Date(start + 1000)) });
    // A minute before the week began: last week's.
    await recordLocalGame(player, { id: randomUUID(), game: localGame(new Date(start - 60_000)) });
    expect(statsWindow("week")).toBe("week");
    const summary = await rollSummary("local", player, "week");
    expect(summary.days).toBe("week");
    expect(summary.tally.games).toBe(2);
    expect((await rollSummary("local", player, 100)).tally.games).toBe(3);
    const csv = await rollExport("local", "games", player, "week");
    expect(csv.trim().split("\n")).toHaveLength(3);
  });

  it("compares a player with everyone, and ranks luck only among enough players", async () => {
    const extra = Array.from({ length: 5 }, () => randomUUID());
    for (const [i, id] of extra.entries()) {
      await query(
        `INSERT INTO users (id, email, username, password_hash)
         VALUES ($1, $2, $3, 'unused')`,
        [id, `p${i}@test.invalid`, `Extra${i}`],
      );
    }
    // Enough throws each to be ranked: several games apiece.
    for (const id of [player, ...extra.slice(0, 4)]) {
      for (let g = 0; g < 3; g++)
        await recordLocalGame(id, { id: randomUUID(), game: localGame() });
    }
    let mine = await rollSummary("local", player);
    expect(mine.everyone?.games).toBe(15);
    // Four others ranked: too few to show where anyone stands.
    expect(mine.luckRank).toBeUndefined();
    for (let g = 0; g < 3; g++)
      await recordLocalGame(extra[4], { id: randomUUID(), game: localGame() });
    mine = await rollSummary("local", player);
    expect(mine.luckRank?.others).toBe(5);
    // Identical games, identical luck: nobody's is lower.
    expect(mine.luckRank?.below).toBe(0);
  });

  it("reports activity by day and players returning week to week", async () => {
    const week = 7 * 86_400_000;
    await recordLocalGame(player, { id: randomUUID(), game: localGame() });
    await recordLocalGame(player, {
      id: randomUUID(),
      game: localGame(new Date(Date.now() - week)),
    });
    await recordLocalGame(james, { id: randomUUID(), game: localGame() });
    const activity = await rollActivity(100);
    const today = activity.daily[activity.daily.length - 1];
    expect(today.players).toBe(2);
    expect(today.byMode.local?.games).toBe(2);
    const last = activity.weekly[activity.weekly.length - 1];
    expect(last.players).toBe(2);
    expect(last.returning).toBe(1);
  });

  it("gives rows from before finished-tracking the count their scores need", async () => {
    await query(
      `INSERT INTO roll_games (key, user_id, mode, played_at, score, turns, banks, busts,
                               banked_points, lost_points, best_turn, tally, throws)
       VALUES ('legacy', $1, 'local', now(), 1200, 0, 0, 0, 0, 0, 0,
               '{"games": 1, "scoreSum": 1200}', '[]')`,
      [player],
    );
    await migrateRollStats();
    const t = (await rollSummary("local", player)).tally;
    expect(t.finished).toBe(1);
    expect(t.scoreSum / t.finished).toBe(1200);
  });

  it("counts super busts after hot dice in rows filed before they were tallied", async () => {
    // Hot dice on a straight, then the fresh five busts: 800 thrown away.
    const throws = encodeThrows([
      { turn: 1, throw: 1, held: "", faces: "12345", atRisk: 0, gain: 500, expectedGain: 400 },
      { turn: 1, throw: 2, held: "", faces: "22346", atRisk: 500, gain: 0, expectedGain: 400 },
      { turn: 2, throw: 1, held: "", faces: "22346", atRisk: 0, gain: 0, expectedGain: 400 },
    ]);
    await query(
      `INSERT INTO roll_games (key, user_id, mode, played_at, score, turns, banks, busts,
                               banked_points, lost_points, best_turn, tally, throws)
       VALUES ('before-hot', $1, 'local', now(), 0, 2, 0, 2, 0, 500, 0,
               '{"games": 1, "finished": 1, "throws": 3, "n5": 3, "b5": 2}', $2)`,
      [player, throws],
    );
    await migrateRollStats();
    await migrateRollStats();
    const t = (await rollSummary("local", player)).tally;
    // Only the re-throw counts: the second turn's bust was its first throw.
    expect(t.n5h).toBe(1);
    expect(t.b5h).toBe(1);
    expect(t.eb5h).toBeGreaterThan(0);
    expect(t.b5).toBe(2);
    // The spread luck is judged by is filled in from the same throws.
    expect(t.vGain).toBeGreaterThan(0);
    // And the luck scores: three throws, a bust among them, so below zero.
    expect(t.vLuckQ).toBeGreaterThan(0);
    expect(t.luckQ).toBeLessThan(0);
  });
});
