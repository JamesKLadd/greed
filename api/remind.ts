/**
 * Tell the game server it is time to look for reminders to send.
 *
 * The server is asleep when nobody is playing, so it cannot watch the clock.
 * This runs on the site's schedule (`crons` in vercel.json) and wakes it. The
 * server decides what, if anything, is due (`sendDue` in reminders.ts), and
 * sends nothing twice however often it is asked, so anyone may call this.
 *
 * The schedule is in UTC and only accurate to the hour, so each round is asked
 * for in every hour that could be the right one, summer or winter, and hours
 * that fall outside both are let go here without waking anybody.
 */

import { recover } from "./wake-server.js";

const SERVER = (process.env.VITE_SERVER_URL || "wss://greed-server.onrender.com")
  .replace(/^ws/, "http")
  .replace(/\/+$/, "");

/** Longer than a cold start, which Render answers only once the server is up. */
const ASK_MS = 75_000;
/**
 * Render sometimes refuses the call that should have woken the server: 429 at
 * once, without starting it. Both mornings' first calls went that way. So a
 * refusal is asked again, for as long as this function may run.
 */
const RETRY_MS = 20_000;
const TRIES = 6;
/** The function is stopped at `maxDuration` in vercel.json, 300 seconds. */
const LAST_TRY_MS = 150_000;

export function worthAsking(now: Date): boolean {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      hour: "numeric",
      hourCycle: "h23",
    }).format(now),
  );
  // The windows themselves are the server's: EVENING and MORNING in reminders.ts.
  return (hour >= 19 && hour < 21) || (hour >= 9 && hour < 11);
}

export async function remind(
  deps: {
    fetcher?: typeof fetch;
    now?: Date;
    restart?: () => Promise<unknown>;
    pause?: (ms: number) => Promise<void>;
  } = {},
): Promise<"skipped" | "asked" | "unreachable"> {
  const {
    fetcher = fetch,
    now = new Date(),
    restart = () => recover(),
    pause = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = deps;
  if (!worthAsking(now)) return "skipped";
  const start = Date.now();
  for (let i = 1; i <= TRIES; i++) {
    try {
      const res = await fetcher(`${SERVER}/api/push/due`, {
        method: "POST",
        signal: AbortSignal.timeout(ASK_MS),
      });
      if (res.ok) return "asked";
      console.error(
        `[remind] try ${i}: the server answered`,
        res.status,
        res.headers.get("x-render-routing") ?? "",
      );
    } catch (err) {
      console.error(`[remind] try ${i}: could not reach the server:`, (err as Error).name);
    }
    // Leave room for one more full wait, and the look below, before the cut-off.
    if (i === TRIES || Date.now() - start > LAST_TRY_MS) break;
    await pause(RETRY_MS);
  }
  // Perhaps Render failed to wake it. A restart takes minutes, so this round is
  // left to the next hour's call, which falls inside the same window.
  await restart();
  return "unreachable";
}

export async function GET(): Promise<Response> {
  return Response.json({ status: await remind() }, { headers: { "Cache-Control": "no-store" } });
}
