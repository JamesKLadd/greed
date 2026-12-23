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
  deps: { fetcher?: typeof fetch; now?: Date; restart?: () => Promise<unknown> } = {},
): Promise<"skipped" | "asked" | "unreachable"> {
  const { fetcher = fetch, now = new Date(), restart = () => recover() } = deps;
  if (!worthAsking(now)) return "skipped";
  try {
    const res = await fetcher(`${SERVER}/api/push/due`, {
      method: "POST",
      signal: AbortSignal.timeout(ASK_MS),
    });
    if (res.ok) return "asked";
    console.error("[remind] the server answered", res.status);
  } catch (err) {
    console.error("[remind] could not reach the server:", (err as Error).name);
  }
  // Perhaps Render failed to wake it. A restart takes minutes, so this round is
  // left to the next hour's call, which falls inside the same window.
  await restart();
  return "unreachable";
}

export async function GET(): Promise<Response> {
  return Response.json({ status: await remind() }, { headers: { "Cache-Control": "no-store" } });
}
