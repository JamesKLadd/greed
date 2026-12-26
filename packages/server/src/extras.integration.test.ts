/** Recaps, replays and reminders, against a real database. */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dailyKey,
  getLegalActions,
  runMoveStart,
  weekKey,
  weeklyPosition,
  type RunMove,
} from "@greed/core";

const sent = vi.hoisted(() => ({
  calls: [] as {
    endpoint: string;
    body: { title: string; body: string; tag: string; url: string };
  }[],
  fail: 0,
}));
vi.mock("web-push", () => ({
  default: {
    generateVAPIDKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
    sendNotification: async (sub: { endpoint: string }, body: string) => {
      sent.calls.push({ endpoint: sub.endpoint, body: JSON.parse(body) });
      if (sent.fail) throw Object.assign(new Error("gone"), { statusCode: sent.fail });
    },
  },
}));

const { getPool, migrate, prune, query } = await import("./db.js");
const { playDailyMove } = await import("./daily.js");
const { playWeeklyMove, weeklyStatus } = await import("./weekly.js");
const { lastWeeklyToWatch, latestRecap, runToWatch, shareLastWeekly, sharedRun } =
  await import("./replays.js");
const { addDevice, noteWeeklyLeader, pushKey, removeDevice, sendDue, sendTest, wording } =
  await import("./reminders.js");
const { statsSettled } = await import("./rollStats.js");

describe.skipIf(!process.env.CHALLENGE_TEST_DATABASE_URL)("extras (Postgres)", () => {
  const schema = `extras_test_${randomUUID().replaceAll("-", "")}`;
  const ann = randomUUID();
  const bob = randomUUID();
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
    await statsSettled();
    await query("TRUNCATE users CASCADE");
    await query(
      `INSERT INTO users (id, email, username, password_hash, profile) VALUES
        ($1, 'ann@t.invalid', 'Ann', 'x', '{"dice":"gold-pumpkin"}'), ($2, 'bob@t.invalid', 'Bob', 'x', '{}')`,
      [ann, bob],
    );
    sent.calls = [];
    sent.fail = 0;
  });
  afterAll(async () => {
    await statsSettled();
    await getPool().end();
    vi.unstubAllEnvs();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  function moves(seed: number): RunMove[] {
    const out: RunMove[] = [];
    while (!weeklyPosition(seed, out).result.complete)
      out.push(
        getLegalActions(runMoveStart(weeklyPosition(seed, out).state)).canBank ? "BANK" : "ROLL",
      );
    return out;
  }
  const scoreOf = (seed: number) => weeklyPosition(seed, moves(seed)).result.score;

  async function playWeekly(user: string, seed: number) {
    const all = moves(seed);
    const last = all.pop()!;
    await query("DELETE FROM weekly_open WHERE user_id = $1", [user]);
    await query("INSERT INTO weekly_open (user_id, week, seed, moves) VALUES ($1, $2, $3, $4)", [
      user,
      weekKey(),
      seed,
      all.join(","),
    ]);
    await playWeeklyMove(user, last);
  }
  async function playDaily(user: string, seed: number, day = dailyKey()) {
    const all = moves(seed);
    const last = all.pop()!;
    await query(
      `INSERT INTO daily_runs (user_id, day, score, turns, banks, busts, hot_dice, best_turn, moves, seed, complete)
       VALUES ($1, $2, 0, 0, 0, 0, 0, 0, $3, $4, false)`,
      [user, day, all.join(","), seed],
    );
    await playDailyMove(user, last, day);
  }
  const ago = (days: number, from = dailyKey()) => {
    const d = new Date(`${from}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - days);
    return d.toISOString().slice(0, 10);
  };

  describe("recap", () => {
    it("is of the attempt just played, even one that is not the best", async () => {
      const [low, high] = [11, 12].sort((a, b) => scoreOf(a) - scoreOf(b));
      await playWeekly(ann, high);
      expect((await latestRecap(ann, "weekly"))!.score).toBe(scoreOf(high));
      await playWeekly(ann, low);
      const recap = await latestRecap(ann, "weekly");
      expect(recap!.score).toBe(scoreOf(low));
      expect(recap!.turns).toHaveLength(10);
      expect(await latestRecap(bob, "weekly")).toBeNull();
      expect(await latestRecap(ann, "daily")).toBeNull();
      await playDaily(ann, 5);
      expect((await latestRecap(ann, "daily"))!.score).toBe(scoreOf(5));
    });
  });

  describe("replay", () => {
    it("plays back to the score on the board, in the player's dice, without the seed", async () => {
      await playWeekly(ann, 987654321);
      const replay = await runToWatch(bob, "weekly", weekKey(), "ann");
      expect(replay).toMatchObject({ username: "Ann", dice: "gold-pumpkin" });
      expect(replay.frames.at(-1)!.total).toBe(scoreOf(987654321));
      expect(replay.score).toBe(scoreOf(987654321));
      expect(JSON.stringify(replay)).not.toContain("987654321");
    });

    it("keeps today's dailies shut until the viewer has played", async () => {
      await playDaily(ann, 5);
      await expect(runToWatch(bob, "daily", dailyKey(), "Ann")).rejects.toMatchObject({
        code: "replay.locked",
      });
      expect((await runToWatch(ann, "daily", dailyKey(), "Ann")).score).toBe(scoreOf(5));
      await playDaily(bob, 6);
      expect((await runToWatch(bob, "daily", dailyKey(), "Ann")).score).toBe(scoreOf(5));
    });

    it("refuses a run that would play back to a different score, and nonsense", async () => {
      await playWeekly(ann, 11);
      await query("UPDATE weekly_runs SET score = score + 50");
      for (const [period, name] of [
        [weekKey(), "Ann"],
        [weekKey(), "Nobody"],
        ["2020-01-06", "Ann"],
        ["'; DROP", "Ann"],
      ])
        await expect(runToWatch(bob, "weekly", period, name)).rejects.toMatchObject({
          code: "replay.unavailable",
        });
    });

    it("keeps a winner's run for good, and says which can be watched", async () => {
      await playWeekly(ann, 11);
      const score = scoreOf(11);
      const old = ago(35, weekKey());
      await query("UPDATE weekly_runs SET week = $1", [old]);
      await prune();
      expect((await query("SELECT 1 FROM weekly_runs")).rowCount).toBe(0);
      expect((await runToWatch(bob, "weekly", old, "Ann")).score).toBe(score);
      expect((await weeklyStatus(bob)).champions).toMatchObject([
        { username: "Ann", week: old, watch: true },
      ]);
      await query("DELETE FROM winner_replays");
      expect((await weeklyStatus(bob)).champions[0].watch).toBe(false);
    });
  });

  describe("the last weekly attempt", () => {
    const [low, high] = [11, 12].sort((a, b) => scoreOf(a) - scoreOf(b));

    it("can be watched when it was not the best, and only by its player", async () => {
      expect((await weeklyStatus(ann)).last).toBeNull();
      await playWeekly(ann, high);
      await playWeekly(ann, low);
      expect((await weeklyStatus(ann)).last).toEqual({ score: scoreOf(low) });
      expect((await lastWeeklyToWatch(ann)).score).toBe(scoreOf(low));
      // What everyone else can open from the board is still the best one.
      expect((await runToWatch(bob, "weekly", weekKey(), "Ann")).score).toBe(scoreOf(high));
      await expect(lastWeeklyToWatch(bob)).rejects.toMatchObject({ code: "replay.unavailable" });
    });

    it("is shared by a link that keeps showing that run after the next one", async () => {
      await expect(shareLastWeekly(ann)).rejects.toMatchObject({ code: "replay.unavailable" });
      await playWeekly(ann, low);
      const id = await shareLastWeekly(ann);
      expect(await shareLastWeekly(ann)).toBe(id);
      await playWeekly(ann, high);
      const run = await sharedRun(id);
      expect(run).toMatchObject({ username: "Ann", dice: "gold-pumpkin", score: scoreOf(low) });
      expect(run.frames.at(-1)!.total).toBe(scoreOf(low));
      expect(Object.keys(run).sort()).toEqual(["dice", "frames", "score", "username"]);
      expect(await shareLastWeekly(ann)).not.toBe(id);
      for (const wrong of ["", "nope", id.slice(1)])
        await expect(sharedRun(wrong)).rejects.toMatchObject({ code: "replay.unavailable" });
    });

    it("lets a link lapse after 90 days", async () => {
      await playWeekly(ann, low);
      const id = await shareLastWeekly(ann);
      await query("UPDATE shared_runs SET shared_at = now() - interval '89 days'");
      await prune();
      expect((await sharedRun(id)).score).toBe(scoreOf(low));
      await query("UPDATE shared_runs SET shared_at = now() - interval '91 days'");
      await prune();
      await expect(sharedRun(id)).rejects.toMatchObject({ code: "replay.unavailable" });
    });
  });

  describe("reminders", () => {
    const device = (user: string, id: string, locale = "en") =>
      addDevice(user, {
        endpoint: `https://fcm.googleapis.com/fcm/send/${id}`,
        keys: { p256dh: "p".repeat(40), auth: "a".repeat(22) },
        locale,
      });
    const played = (user: string, ...days: string[]) =>
      Promise.all(
        days.map((d) => query("INSERT INTO daily_completions VALUES ($1, $2)", [user, d])),
      );
    // A Wednesday in January, so Central is UTC-6. 01:30 UTC Thursday is 7:30 PM.
    const DAY = "2027-01-13";
    const EVENING = new Date("2027-01-14T01:30:00Z");

    const attempts = (user: string, day: string, n: number) =>
      query(
        `INSERT INTO weekly_attempts VALUES ($1, $2, $3)
         ON CONFLICT (user_id, day) DO UPDATE SET n = $3`,
        [user, day, n],
      );
    const titles = () =>
      sent.calls.map((c) => [c.endpoint.split("/").at(-1), c.body.title, c.body.url]);

    it("goes out until the Daily AND every Weekly attempt are done, once a night", async () => {
      await device(ann, "ann");
      await played(ann, ago(1, DAY));
      const tonight = async () => {
        sent.calls = [];
        await query("DELETE FROM push_sent");
        await sendDue(EVENING);
        await sendDue(EVENING);
        return titles();
      };
      const daily = "/?challenge=daily";
      const weekly = "/?challenge=weekly";
      expect(await tonight()).toEqual([["ann", "Today's Daily is still waiting", daily]]);
      expect(sent.calls[0].body.body).toContain("today's Daily and 10 Weekly attempts");
      await attempts(ann, DAY, 10);
      expect(await tonight()).toEqual([["ann", "Today's Daily is still waiting", daily]]);
      expect(sent.calls[0].body.body).toBe("Play today's Daily before midnight Central.");
      await played(ann, DAY);
      await attempts(ann, DAY, 4);
      expect(await tonight()).toEqual([["ann", "6 Weekly attempts left today", weekly]]);
      await attempts(ann, DAY, 9);
      expect(await tonight()).toEqual([["ann", "1 Weekly attempt left today", weekly]]);
      await attempts(ann, DAY, 10);
      expect(await tonight()).toEqual([]);
    });

    it("leads with a streak of three or more that ends tonight", async () => {
      await device(ann, "ann");
      await played(ann, ago(1, DAY), ago(2, DAY), ago(3, DAY));
      await sendDue(EVENING);
      expect(titles()[0][1]).toBe("Your 3-day streak ends tonight");
    });

    it("gives up on somebody who has not played for a week", async () => {
      await device(ann, "ann");
      await device(bob, "bob");
      await played(ann, ago(8, DAY));
      await attempts(bob, ago(7, DAY), 1);
      await sendDue(EVENING);
      expect(titles().map((c) => c[0])).toEqual(["bob"]);
    });

    it("sends a test to the player's own device, and nobody else's", async () => {
      await device(ann, "ann");
      const at = "https://fcm.googleapis.com/fcm/send/ann";
      expect(await sendTest(bob, at)).toBe(false);
      expect(sent.calls).toEqual([]);
      expect(await sendTest(ann, at)).toBe(true);
      expect(titles()[0][1]).toBe("Reminders are working");
      vi.spyOn(console, "error").mockImplementation(() => {});
      sent.fail = 410;
      expect(await sendTest(ann, at)).toBe(false);
    });

    it("says every mix of what is left in every language", () => {
      for (const locale of ["en", "es", "fr"] as const)
        for (const daily of [true, false])
          for (const n of [0, 1, 7])
            for (const weeks of [0, 3]) {
              if (!daily && !n) continue;
              const note = { kind: "evening", daily, attempts: n, days: 0, weeks } as const;
              const { title, body } = wording(locale, note);
              expect(title.length, title).toBeGreaterThan(5);
              expect(title.length, title).toBeLessThan(50);
              expect(`${title} ${body}`).not.toMatch(/undefined|NaN|\b0\b/);
              if (n === 7 && !weeks) expect(`${title} ${body}`).toContain("7");
            }
    });

    it("sends nothing at any other hour, in winter or summer", async () => {
      await device(ann, "ann");
      for (const [day, at, due] of [
        [DAY, "2027-01-14T00:30:00Z", 0], // 6:30 PM CST
        [DAY, "2027-01-14T04:00:00Z", 0], // 10 PM
        ["2027-07-14", "2027-07-15T00:30:00Z", 1], // 7:30 PM CDT
      ] as const) {
        sent.calls = [];
        await query("TRUNCATE push_sent, daily_completions");
        await played(ann, ago(1, day), ago(2, day), ago(3, day));
        await sendDue(new Date(at));
        expect(sent.calls, at).toHaveLength(due);
      }
    });

    it("leads with a weekly streak on Sunday only, however long since they played", async () => {
      await device(ann, "ann");
      for (const w of ["2027-01-04", "2026-12-28"])
        await query("INSERT INTO weekly_completions VALUES ($1, $2)", [ann, w]);
      await sendDue(new Date("2027-01-17T01:30:00Z")); // Saturday evening
      expect(sent.calls).toEqual([]);
      await sendDue(new Date("2027-01-18T01:30:00Z")); // Sunday evening
      expect(sent.calls[0].body.title).toBe("Your 2-week streak ends tonight");
      expect(sent.calls.map((c) => [c.body.tag, c.body.url])).toEqual([
        ["evening", "/?challenge=daily"],
      ]);
    });

    it("announces a holiday Daily in the morning, in the player's language", async () => {
      await device(ann, "ann", "fr");
      await sendDue(new Date("2027-02-13T15:30:00Z"));
      expect(sent.calls).toEqual([]);
      await sendDue(new Date("2027-02-14T15:30:00Z"));
      expect(sent.calls.map((c) => c.body.title)).toEqual(["Quotidien spécial : Saint-Valentin"]);
    });

    it("tells the player who was passed, not on the first score or a repeat", async () => {
      await device(ann, "ann");
      await device(bob, "bob");
      const [low, high] = [11, 12].sort((a, b) => scoreOf(a) - scoreOf(b));
      await playWeekly(ann, low);
      await statsSettled();
      expect(sent.calls).toEqual([]);
      await playWeekly(bob, high);
      await statsSettled();
      expect(sent.calls.map((c) => [c.endpoint.split("/").at(-1), c.body.title])).toEqual([
        ["ann", "Bob just took first place"],
      ]);
      await noteWeeklyLeader(weekKey());
      expect(sent.calls).toHaveLength(1);
    });

    it("tells them every time, however often the lead changes hands in a day", async () => {
      await device(ann, "ann");
      await device(bob, "bob");
      const scores = new Map([1, 2, 3, 4, 5, 6, 7, 8].map((seed) => [scoreOf(seed), seed]));
      const rising = [...scores].sort(([a], [b]) => a - b).map(([, seed]) => seed);
      rising.splice(0, rising.length - 5);
      expect(rising).toHaveLength(5);
      for (const [i, seed] of rising.entries()) {
        await playWeekly(i % 2 ? bob : ann, seed);
        await statsSettled();
      }
      expect(sent.calls.map((c) => c.endpoint.split("/").at(-1))).toEqual([
        "ann",
        "bob",
        "ann",
        "bob",
      ]);
    });

    it("forgets a device that is gone, keeps one that is only failing", async () => {
      await device(ann, "ann");
      await played(ann, ago(1, DAY), ago(2, DAY), ago(3, DAY));
      vi.spyOn(console, "error").mockImplementation(() => {});
      sent.fail = 500;
      await sendDue(EVENING);
      expect((await query("SELECT 1 FROM push_devices")).rowCount).toBe(1);
      await query("DELETE FROM push_sent");
      sent.fail = 410;
      await sendDue(EVENING);
      expect((await query("SELECT 1 FROM push_devices")).rowCount).toBe(0);
    });

    it("will only ever send to a real push service", async () => {
      const keys = { p256dh: "p".repeat(40), auth: "a".repeat(22) };
      for (const endpoint of [
        "http://fcm.googleapis.com/x",
        "https://evil.example/fcm.googleapis.com",
        "https://fcm.googleapis.com.evil.example/x",
        "https://fcm.googleapis.com:8443/x",
        "https://user@169.254.169.254/latest",
        "nonsense",
      ])
        await expect(addDevice(ann, { endpoint, keys }), endpoint).rejects.toMatchObject({
          code: "push.invalid",
        });
      await addDevice(ann, { endpoint: "https://web.push.apple.com/abc", keys });
      await addDevice(ann, {
        endpoint: "https://updates.push.services.mozilla.com/wpush/v2/abc",
        keys,
      });
    });

    it("moves a device to whoever signs in on it, and lets only them remove it", async () => {
      await device(ann, "shared");
      await device(bob, "shared");
      const owner = async () => (await query("SELECT user_id FROM push_devices")).rows;
      expect(await owner()).toEqual([{ user_id: bob }]);
      await removeDevice(ann, "https://fcm.googleapis.com/fcm/send/shared");
      expect(await owner()).toHaveLength(1);
      await removeDevice(bob, "https://fcm.googleapis.com/fcm/send/shared");
      expect(await owner()).toHaveLength(0);
    });

    it("keeps one key pair across restarts", async () => {
      expect(await pushKey()).toBe("pub");
      expect(
        (await query("SELECT value FROM server_secrets WHERE name = 'vapid'")).rows,
      ).toHaveLength(1);
    });
  });
});
