/**
 * Push notifications: what is left to play today, a holiday's prize up for
 * grabs, or somebody taking your place at the top of the weekly.
 *
 * Only to devices whose owner turned them on, and never twice: the evening one
 * is a single message naming whatever is unfinished (the Daily, Weekly attempts
 * or both), silent once everything is done, and the evening and holiday ones go
 * to a player at most once a day however many times they are asked for.
 *
 * This server is usually asleep in the evening, so it cannot keep the time. The
 * site's host does (api/remind.ts, on a schedule), and calls `sendDue`, which
 * decides for itself what, if anything, is due now. That is why the call needs
 * no password: made at the wrong time it does nothing, and made twice it sends
 * nothing twice.
 */

import webpush from "web-push";
import {
  dailyKey,
  holidayOfChallenge,
  weekKey,
  weeklyAllowance,
  zonedParts,
  type Holiday,
} from "@greed/core";
import { AccountError } from "./accounts.js";
import { currentDailyStreak } from "./daily-streaks.js";
import { query } from "./db.js";
import { WEEKLY_ORDER } from "./ranking.js";
import { currentWeeklyStreak } from "./weekly-streaks.js";

/** The shortest streaks worth naming as the thing at stake. */
const DAILY_STREAK = 3;
const WEEKLY_STREAK = 2;
/** Central hours each round may go out in. The schedule is loose by an hour. */
const EVENING = [19, 21] as const;
const MORNING = [9, 11] as const;
/**
 * Days without playing before the evening reminder gives up on a player.
 * Somebody who has drifted away would otherwise be told every night, for good.
 */
const LAPSED_DAYS = 7;
const MAX_DEVICES = 10;

export async function migrateReminders(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS server_secrets (
     name       text PRIMARY KEY,
     value      text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   );`);
  await query(`
    CREATE TABLE IF NOT EXISTS push_devices (
      endpoint   text PRIMARY KEY,
      user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      p256dh     text NOT NULL,
      auth       text NOT NULL,
      locale     text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  await query(`CREATE INDEX IF NOT EXISTS push_devices_user_idx ON push_devices (user_id);`);
  // What has been sent, so asking twice cannot send twice.
  await query(`
    CREATE TABLE IF NOT EXISTS push_sent (
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind    text NOT NULL,
      day     date NOT NULL,
      PRIMARY KEY (user_id, kind, day)
    );
  `);
  // Who was last known to be leading each week, to notice when it changes.
  await query(`
    CREATE TABLE IF NOT EXISTS weekly_leaders (
      week    date PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE
    );
  `);
}

// ------------------------------------------------------------------ devices

let keys: Promise<{ publicKey: string; privateKey: string }> | null = null;

/**
 * The key pair push services know this server by. Made once and kept in the
 * database: every subscription is tied to it, so a new pair would silently
 * strand every device that had turned reminders on.
 */
function vapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  keys ??= (async () => {
    await query(
      `INSERT INTO server_secrets (name, value) VALUES ('vapid', $1) ON CONFLICT (name) DO NOTHING`,
      [JSON.stringify(webpush.generateVAPIDKeys())],
    );
    const { rows } = await query<{ value: string }>(
      `SELECT value FROM server_secrets WHERE name = 'vapid'`,
    );
    return JSON.parse(rows[0].value) as { publicKey: string; privateKey: string };
  })().catch((err) => {
    keys = null;
    throw err;
  });
  return keys;
}

export const pushKey = async (): Promise<string> => (await vapidKeys()).publicKey;

/**
 * The push services browsers use. The address comes from the client and this
 * server then sends requests to it, so it must be one of theirs and nothing
 * else — or anyone could aim the server at an address of their choosing.
 */
const PUSH_HOSTS =
  /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;

function cleanEndpoint(raw: unknown): string {
  try {
    const url = new URL(String(raw));
    if (url.protocol === "https:" && !url.port && PUSH_HOSTS.test(url.hostname))
      if (url.href.length <= 1000) return url.href;
  } catch {
    /* not an address at all */
  }
  throw new AccountError(400, "This device can't receive reminders.", "push.invalid");
}

const cleanKey = (raw: unknown): string => {
  if (typeof raw === "string" && /^[A-Za-z0-9_=-]{16,120}$/.test(raw)) return raw;
  throw new AccountError(400, "This device can't receive reminders.", "push.invalid");
};

export async function addDevice(userId: string, body: Record<string, unknown>): Promise<void> {
  const endpoint = cleanEndpoint(body.endpoint);
  const k = (body.keys ?? {}) as Record<string, unknown>;
  const locale = body.locale === "es" || body.locale === "fr" ? body.locale : "en";
  // A device belongs to whoever is signed in on it now.
  await query(
    `INSERT INTO push_devices (endpoint, user_id, p256dh, auth, locale) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh,
       auth = EXCLUDED.auth, locale = EXCLUDED.locale`,
    [endpoint, userId, cleanKey(k.p256dh), cleanKey(k.auth), locale],
  );
  await query(
    `DELETE FROM push_devices WHERE user_id = $1 AND endpoint NOT IN (
       SELECT endpoint FROM push_devices WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2)`,
    [userId, MAX_DEVICES],
  );
}

export async function removeDevice(userId: string, endpoint: unknown): Promise<void> {
  await query(`DELETE FROM push_devices WHERE user_id = $1 AND endpoint = $2`, [
    userId,
    String(endpoint ?? ""),
  ]);
}

// ----------------------------------------------------------------- messages

type Locale = "en" | "es" | "fr";
/** What a player still has to play tonight, and any streak that rides on it. */
interface Evening {
  kind: "evening";
  daily: boolean;
  attempts: number;
  /** Streaks that end tonight unless they play; 0 for none. */
  days: number;
  weeks: number;
}
type Note = Evening | { kind: "lead"; name: string } | { kind: "holiday"; holiday: Holiday };

const HOLIDAYS: Record<Locale, Record<Holiday, string>> = {
  en: {
    newyear: "New Year's",
    valentines: "Valentine's",
    stpatricks: "St. Patrick's",
    summer: "Fourth of July",
    halloween: "Halloween",
    thanksgiving: "Thanksgiving",
    christmas: "Christmas",
  },
  es: {
    newyear: "Año Nuevo",
    valentines: "San Valentín",
    stpatricks: "San Patricio",
    summer: "el 4 de julio",
    halloween: "Halloween",
    thanksgiving: "Acción de Gracias",
    christmas: "Navidad",
  },
  fr: {
    newyear: "Nouvel An",
    valentines: "Saint-Valentin",
    stpatricks: "Saint-Patrick",
    summer: "4 juillet",
    halloween: "Halloween",
    thanksgiving: "Thanksgiving",
    christmas: "Noël",
  },
};

/** One language's words. Titles name the most urgent thing; bodies, all that is left. */
interface Words {
  streakDays: (n: number) => string;
  streakWeeks: (n: number) => string;
  dailyWaiting: string;
  attemptsLeft: (n: number) => string;
  playDaily: string;
  playWeekly: string;
  playBoth: (n: number) => string;
  playAttempts: string;
  lead: (who: string) => [string, string];
  holiday: (name: string) => [string, string];
  test: [string, string];
}

const WORDS: Record<Locale, Words> = {
  en: {
    streakDays: (n) => `Your ${n}-day streak ends tonight`,
    streakWeeks: (n) => `Your ${n}-week streak ends tonight`,
    dailyWaiting: "Today's Daily is still waiting",
    attemptsLeft: (n) =>
      n === 1 ? "1 Weekly attempt left today" : `${n} Weekly attempts left today`,
    playDaily: "Play today's Daily before midnight Central.",
    playWeekly: "Finish one Weekly run before midnight Central to keep it.",
    playBoth: (n) =>
      `You have today's Daily and ${n === 1 ? "1 Weekly attempt" : `${n} Weekly attempts`} to play before midnight Central.`,
    playAttempts: "Use them before midnight Central.",
    lead: (who) => [
      `${who} just took first place`,
      "You've been knocked off the top of the Weekly. Take it back.",
    ],
    holiday: (h) => [
      `The ${h} Daily is on`,
      "Win it and the gold dice are yours. One run, today only.",
    ],
    test: ["Reminders are working", "This is what one looks like."],
  },
  es: {
    streakDays: (n) => `Tu racha de ${n} días termina esta noche`,
    streakWeeks: (n) => `Tu racha de ${n} semanas termina esta noche`,
    dailyWaiting: "Aún te espera el Diario de hoy",
    attemptsLeft: (n) =>
      n === 1 ? "Te queda 1 intento del Semanal hoy" : `Te quedan ${n} intentos del Semanal hoy`,
    playDaily: "Juega el Diario de hoy antes de la medianoche (hora central).",
    playWeekly:
      "Termina una partida del Semanal antes de la medianoche (hora central) para mantenerla.",
    playBoth: (n) =>
      `Te quedan el Diario de hoy y ${n === 1 ? "1 intento" : `${n} intentos`} del Semanal antes de la medianoche (hora central).`,
    playAttempts: "Aprovéchalo antes de la medianoche (hora central).",
    lead: (who) => [
      `${who} acaba de ponerse en cabeza`,
      "Has perdido el primer puesto del Semanal. Recupéralo.",
    ],
    holiday: (h) => [
      `Ya está el Diario especial: ${h}`,
      "Gánalo y los dados de oro serán tuyos. Una sola partida, solo hoy.",
    ],
    test: ["Los recordatorios funcionan", "Así se ve uno."],
  },
  fr: {
    streakDays: (n) => `Votre série de ${n} jours s'arrête ce soir`,
    streakWeeks: (n) => `Votre série de ${n} semaines s'arrête ce soir`,
    dailyWaiting: "Le Quotidien du jour vous attend",
    attemptsLeft: (n) =>
      n === 1
        ? "Encore 1 essai de l'Hebdo aujourd'hui"
        : `Encore ${n} essais de l'Hebdo aujourd'hui`,
    playDaily: "Jouez le Quotidien avant minuit (heure centrale).",
    playWeekly: "Terminez une partie de l'Hebdo avant minuit (heure centrale) pour la garder.",
    playBoth: (n) =>
      `Il vous reste le Quotidien et ${n === 1 ? "1 essai" : `${n} essais`} de l'Hebdo avant minuit (heure centrale).`,
    playAttempts: "À jouer avant minuit (heure centrale).",
    lead: (who) => [
      `${who} vient de prendre la tête`,
      "Vous avez perdu la première place de l'Hebdo. Reprenez-la.",
    ],
    holiday: (h) => [
      `Quotidien spécial : ${h}`,
      "Gagnez-le et les dés en or sont à vous. Une seule partie, aujourd'hui.",
    ],
    test: ["Les rappels fonctionnent", "Voici à quoi ils ressemblent."],
  },
};

export function wording(locale: Locale, note: Note): { title: string; body: string } {
  const w = WORDS[locale];
  if (note.kind === "evening") {
    const { daily, attempts, days, weeks } = note;
    return {
      title: days
        ? w.streakDays(days)
        : weeks
          ? w.streakWeeks(weeks)
          : daily
            ? w.dailyWaiting
            : w.attemptsLeft(attempts),
      body:
        daily && attempts
          ? w.playBoth(attempts)
          : daily
            ? w.playDaily
            : weeks
              ? w.playWeekly
              : w.playAttempts,
    };
  }
  const [title, body] =
    note.kind === "lead" ? w.lead(note.name) : w.holiday(HOLIDAYS[locale][note.holiday]);
  return { title, body };
}

const opens = (note: Note) =>
  note.kind === "lead" || (note.kind === "evening" && !note.daily) ? "weekly" : "daily";

interface Device {
  endpoint: string;
  p256dh: string;
  auth: string;
  locale: Locale;
}

/** Hand one message to a device's push service; false when it would not take it. */
async function deliver(
  d: Device,
  kind: string,
  message: { title: string; body: string; url: string },
  ttl: number,
): Promise<boolean> {
  const vapidDetails = {
    ...(await vapidKeys()),
    subject: process.env.APP_URL?.startsWith("https://")
      ? process.env.APP_URL
      : "https://playgreed.vercel.app",
  };
  try {
    await webpush.sendNotification(
      { endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } },
      JSON.stringify({ ...message, tag: kind }),
      { vapidDetails, TTL: ttl, timeout: 10_000 },
    );
    return true;
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    // Gone for good: the browser was uninstalled, or reminders turned off.
    if (status === 404 || status === 410)
      await query(`DELETE FROM push_devices WHERE endpoint = $1`, [d.endpoint]);
    console.error(`[reminders] ${kind} not delivered:`, status ?? (err as Error).name);
    return false;
  }
}

/** Send this device a message now, so its owner can see that reminders arrive. */
export async function sendTest(userId: string, endpoint: unknown): Promise<boolean> {
  const { rows } = await query<Device>(
    `SELECT endpoint, p256dh, auth, locale FROM push_devices WHERE user_id = $1 AND endpoint = $2`,
    [userId, String(endpoint ?? "")],
  );
  const d = rows[0];
  if (!d) return false;
  const [title, body] = WORDS[d.locale].test;
  return deliver(d, "test", { title, body, url: "/" }, 300);
}

/**
 * Send to every device a player has. Returns how many took it.
 *
 * With `onceOn`, at most once per kind on that day, for the rounds that are
 * asked for more than once. Being passed has no such limit: it is news each
 * time it happens, and the leader changing is already seen only once.
 */
async function notify(
  userId: string,
  note: Note,
  ttl: number,
  onceOn: string | null,
): Promise<number> {
  const { rows: devices } = await query<Device>(
    `SELECT endpoint, p256dh, auth, locale FROM push_devices WHERE user_id = $1`,
    [userId],
  );
  if (devices.length === 0) return 0;
  if (onceOn !== null) {
    // Claimed before sending: a repeat is worse than a miss.
    const { rowCount } = await query(
      `INSERT INTO push_sent (user_id, kind, day) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [userId, note.kind, onceOn],
    );
    if (!rowCount) return 0;
  }
  const took = await Promise.all(
    devices.map((d) =>
      deliver(d, note.kind, { ...wording(d.locale, note), url: `/?challenge=${opens(note)}` }, ttl),
    ),
  );
  return took.filter(Boolean).length;
}

const shift = (day: string, by: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + by);
  return d.toISOString().slice(0, 10);
};

/** Send whatever is due at this moment, which most of the time is nothing. */
export async function sendDue(now = new Date()): Promise<void> {
  const { hour } = zonedParts(now.getTime());
  const within = ([from, to]: readonly [number, number]) => hour >= from && hour < to;
  const round = within(MORNING) ? "morning" : within(EVENING) ? "evening" : null;
  if (!round) return;
  const day = dailyKey(now);
  const ttl = (24 - hour) * 3600;
  const due = round === "morning" ? await dueThisMorning(day) : await dueTonight(day, weekKey(now));
  let took = 0;
  for (const [userId, note] of due) took += await notify(userId, note, ttl, day);
  // The one trace of a round that had nothing to say, which from a phone looks
  // exactly like one that never ran.
  console.log(`[reminders] ${round} ${day}: ${due.length} due, ${took} delivered`);
}

/** The holiday Daily, to everyone who has not played it. */
async function dueThisMorning(day: string): Promise<[string, Note][]> {
  const holiday = holidayOfChallenge("daily", day);
  if (!holiday) return [];
  const { rows } = await query<{ user_id: string }>(
    `SELECT DISTINCT user_id FROM push_devices d WHERE NOT EXISTS (
       SELECT 1 FROM daily_completions c WHERE c.user_id = d.user_id AND c.day = $1)`,
    [day],
  );
  return rows.map((r) => [r.user_id, { kind: "holiday", holiday }]);
}

/** Everyone with the Daily or any of today's Weekly attempts still to play. */
async function dueTonight(day: string, week: string): Promise<[string, Note][]> {
  const { rows } = await query<{
    user_id: string;
    daily_done: boolean;
    week_done: boolean;
    used: number;
    active: boolean;
  }>(
    `SELECT p.user_id,
            EXISTS (SELECT 1 FROM daily_completions c
                     WHERE c.user_id = p.user_id AND c.day = $1) AS daily_done,
            EXISTS (SELECT 1 FROM weekly_completions c
                     WHERE c.user_id = p.user_id AND c.week = $2) AS week_done,
            COALESCE((SELECT a.n FROM weekly_attempts a
                       WHERE a.user_id = p.user_id AND a.day = $1), 0) AS used,
            EXISTS (SELECT 1 FROM daily_completions c
                     WHERE c.user_id = p.user_id AND c.day >= $1::date - $3::int)
              OR EXISTS (SELECT 1 FROM weekly_attempts a
                          WHERE a.user_id = p.user_id AND a.day >= $1::date - $3::int) AS active
       FROM (SELECT DISTINCT user_id FROM push_devices) p`,
    [day, week, LAPSED_DAYS],
  );
  const { limit, per } = weeklyAllowance(week);
  const ration = per === "day" && limit !== null ? limit : 0;
  const sunday = day === shift(week, 6); // the week's last day
  const due: [string, Note][] = [];
  for (const r of rows) {
    const daily = !r.daily_done;
    const attempts = Math.max(0, ration - r.used);
    if (!daily && attempts === 0) continue;
    const days = daily ? await currentDailyStreak(r.user_id, shift(day, -1)) : 0;
    const weeks =
      sunday && !r.week_done ? await currentWeeklyStreak(r.user_id, shift(week, -7)) : 0;
    const note: Evening = {
      kind: "evening",
      daily,
      attempts,
      days: days >= DAILY_STREAK ? days : 0,
      weeks: weeks >= WEEKLY_STREAK ? weeks : 0,
    };
    if (r.active || note.weeks) due.push([r.user_id, note]);
  }
  return due;
}

/**
 * An attempt has been scored: tell whoever it knocked off the top, if anyone.
 *
 * Run after the move that ended the attempt has been answered, never before —
 * see `settle` in weekly.ts for what a slower last move gives away.
 */
export async function noteWeeklyLeader(week: string): Promise<void> {
  const { rows: top } = await query<{ user_id: string; username: string }>(
    `SELECT r.user_id, u.username FROM (
       SELECT user_id FROM weekly_runs WHERE week = $1 AND score > 0
        ORDER BY ${WEEKLY_ORDER} LIMIT 1) r
       JOIN users u ON u.id = r.user_id`,
    [week],
  );
  const leader = top[0];
  if (!leader) return;
  const { rows } = await query<{ before: string | null }>(
    `WITH old AS (SELECT user_id FROM weekly_leaders WHERE week = $1)
     INSERT INTO weekly_leaders (week, user_id) VALUES ($1, $2)
     ON CONFLICT (week) DO UPDATE SET user_id = EXCLUDED.user_id
       WHERE weekly_leaders.user_id <> EXCLUDED.user_id
     RETURNING (SELECT user_id FROM old) AS before`,
    [week, leader.user_id],
  );
  const before = rows[0]?.before;
  if (!before || before === leader.user_id) return;
  const took = await notify(before, { kind: "lead", name: leader.username }, 12 * 3600, null);
  console.log(`[reminders] new weekly leader: told the last one on ${took} device(s)`);
}
