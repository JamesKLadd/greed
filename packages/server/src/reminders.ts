/**
 * Push notifications: a streak about to end, a holiday's prize up for grabs, or
 * somebody taking your place at the top of the weekly.
 *
 * Only to devices whose owner turned them on, and never to nag: the evening and
 * holiday ones go only to people who have not played yet, and each kind is sent
 * at most once a day to a player however many times it is asked for.
 *
 * This server is usually asleep in the evening, so it cannot keep the time. The
 * site's host does (api/remind.ts, on a schedule), and calls `sendDue`, which
 * decides for itself what, if anything, is due now. That is why the call needs
 * no password: made at the wrong time it does nothing, and made twice it sends
 * nothing twice.
 */

import webpush from "web-push";
import { dailyKey, holidayOfChallenge, weekKey, zonedParts, type Holiday } from "@greed/core";
import { AccountError } from "./accounts.js";
import { currentDailyStreak } from "./daily-streaks.js";
import { query } from "./db.js";
import { WEEKLY_ORDER } from "./ranking.js";
import { currentWeeklyStreak } from "./weekly-streaks.js";

/** The shortest streaks worth interrupting somebody's evening for. */
const DAILY_STREAK = 3;
const WEEKLY_STREAK = 2;
/** Central hours each round may go out in. The schedule is loose by an hour. */
const EVENING = [19, 21] as const;
const MORNING = [9, 11] as const;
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
type Note =
  | { kind: "daily-streak"; days: number }
  | { kind: "weekly-streak"; weeks: number }
  | { kind: "lead"; name: string }
  | { kind: "holiday"; holiday: Holiday };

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

export function wording(locale: Locale, note: Note): { title: string; body: string } {
  const say = {
    en: {
      daily: (n: number) => [
        `Your ${n}-day streak ends tonight`,
        "Play today's Daily before midnight Central to keep it.",
      ],
      weekly: (n: number) => [
        `Your ${n}-week streak ends tonight`,
        "Finish one Weekly run before midnight Central to keep it.",
      ],
      lead: (who: string) => [
        `${who} just took first place`,
        "You've been knocked off the top of the Weekly. Take it back.",
      ],
      holiday: (h: string) => [
        `The ${h} Daily is on`,
        "Win it and the gold dice are yours. One run, today only.",
      ],
    },
    es: {
      daily: (n: number) => [
        `Tu racha de ${n} días termina esta noche`,
        "Juega el Diario de hoy antes de la medianoche (hora central) para mantenerla.",
      ],
      weekly: (n: number) => [
        `Tu racha de ${n} semanas termina esta noche`,
        "Termina una partida del Semanal antes de la medianoche (hora central) para mantenerla.",
      ],
      lead: (who: string) => [
        `${who} acaba de ponerse en cabeza`,
        "Has perdido el primer puesto del Semanal. Recupéralo.",
      ],
      holiday: (h: string) => [
        `Ya está el Diario especial: ${h}`,
        "Gánalo y los dados de oro serán tuyos. Una sola partida, solo hoy.",
      ],
    },
    fr: {
      daily: (n: number) => [
        `Votre série de ${n} jours s'arrête ce soir`,
        "Jouez le Quotidien avant minuit (heure centrale) pour la garder.",
      ],
      weekly: (n: number) => [
        `Votre série de ${n} semaines s'arrête ce soir`,
        "Terminez une partie de l'Hebdo avant minuit (heure centrale) pour la garder.",
      ],
      lead: (who: string) => [
        `${who} vient de prendre la tête`,
        "Vous avez perdu la première place de l'Hebdo. Reprenez-la.",
      ],
      holiday: (h: string) => [
        `Quotidien spécial : ${h}`,
        "Gagnez-le et les dés en or sont à vous. Une seule partie, aujourd'hui.",
      ],
    },
  }[locale];
  const [title, body] =
    note.kind === "daily-streak"
      ? say.daily(note.days)
      : note.kind === "weekly-streak"
        ? say.weekly(note.weeks)
        : note.kind === "lead"
          ? say.lead(note.name)
          : say.holiday(HOLIDAYS[locale][note.holiday]);
  return { title, body };
}

const opens = (note: Note) =>
  note.kind === "weekly-streak" || note.kind === "lead" ? "weekly" : "daily";

/** Send to every device a player has, once per kind per day. */
async function notify(userId: string, day: string, note: Note, ttl: number): Promise<void> {
  const { rows: devices } = await query<{
    endpoint: string;
    p256dh: string;
    auth: string;
    locale: Locale;
  }>(`SELECT endpoint, p256dh, auth, locale FROM push_devices WHERE user_id = $1`, [userId]);
  if (devices.length === 0) return;
  // Claimed before sending: a repeat is worse than a miss.
  const { rowCount } = await query(
    `INSERT INTO push_sent (user_id, kind, day) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [userId, note.kind, day],
  );
  if (!rowCount) return;
  const vapidDetails = {
    ...(await vapidKeys()),
    subject: process.env.APP_URL?.startsWith("https://")
      ? process.env.APP_URL
      : "https://playgreed.vercel.app",
  };
  await Promise.all(
    devices.map(async (d) => {
      const payload = {
        ...wording(d.locale, note),
        tag: note.kind,
        url: `/?challenge=${opens(note)}`,
      };
      try {
        await webpush.sendNotification(
          { endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } },
          JSON.stringify(payload),
          { vapidDetails, TTL: ttl, timeout: 10_000 },
        );
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        // Gone for good: the browser was uninstalled, or reminders turned off.
        if (status === 404 || status === 410)
          await query(`DELETE FROM push_devices WHERE endpoint = $1`, [d.endpoint]);
        else
          console.error(`[reminders] ${note.kind} not delivered:`, status ?? (err as Error).name);
      }
    }),
  );
}

const shift = (day: string, by: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + by);
  return d.toISOString().slice(0, 10);
};

/** Send whatever is due at this moment, which most of the time is nothing. */
export async function sendDue(now = new Date()): Promise<void> {
  const { hour } = zonedParts(now.getTime());
  const day = dailyKey(now);
  const within = ([from, to]: readonly [number, number]) => hour >= from && hour < to;
  const untilMidnight = (24 - hour) * 3600;

  if (within(MORNING)) {
    const holiday = holidayOfChallenge("daily", day);
    if (!holiday) return;
    const { rows } = await query<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM push_devices d WHERE NOT EXISTS (
         SELECT 1 FROM daily_completions c WHERE c.user_id = d.user_id AND c.day = $1)`,
      [day],
    );
    for (const { user_id } of rows)
      await notify(user_id, day, { kind: "holiday", holiday }, untilMidnight);
    return;
  }
  if (!within(EVENING)) return;

  const { rows: daily } = await query<{ user_id: string }>(
    `SELECT DISTINCT d.user_id FROM push_devices d
       JOIN daily_completions y ON y.user_id = d.user_id AND y.day = $1::date - 1
      WHERE NOT EXISTS (
        SELECT 1 FROM daily_completions c WHERE c.user_id = d.user_id AND c.day = $1)`,
    [day],
  );
  for (const { user_id } of daily) {
    const days = await currentDailyStreak(user_id, shift(day, -1));
    if (days >= DAILY_STREAK)
      await notify(user_id, day, { kind: "daily-streak", days }, untilMidnight);
  }

  const week = weekKey(now);
  if (day !== shift(week, 6)) return; // Sunday, the week's last day
  const { rows: weekly } = await query<{ user_id: string }>(
    `SELECT DISTINCT d.user_id FROM push_devices d
       JOIN weekly_completions y ON y.user_id = d.user_id AND y.week = $1::date - 7
      WHERE NOT EXISTS (
        SELECT 1 FROM weekly_completions c WHERE c.user_id = d.user_id AND c.week = $1)`,
    [week],
  );
  for (const { user_id } of weekly) {
    const weeks = await currentWeeklyStreak(user_id, shift(week, -7));
    if (weeks >= WEEKLY_STREAK)
      await notify(user_id, day, { kind: "weekly-streak", weeks }, untilMidnight);
  }
}

/**
 * An attempt has been scored: tell whoever it knocked off the top, if anyone.
 *
 * Run after the move that ended the attempt has been answered, never before —
 * see `settle` in weekly.ts for what a slower last move gives away.
 */
export async function noteWeeklyLeader(week: string, now = new Date()): Promise<void> {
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
  if (before && before !== leader.user_id)
    await notify(before, dailyKey(now), { kind: "lead", name: leader.username }, 12 * 3600);
}
