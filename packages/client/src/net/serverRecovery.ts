/**
 * What the game does when it cannot reach the server.
 *
 * The server sleeps when nobody is playing, and Render wakes it badly in two
 * ways. Sometimes it turns the first requests away without starting it, and
 * asking again is all it takes. Occasionally the start itself fails, and then
 * every request is refused until it is redeployed; `/api/wake-server` on the
 * site's own host can tell that apart and start the redeploy.
 *
 * Either way this says what is going on, keeps asking, and lets the screens
 * that failed know when to try again. The first kind used to be left alone as
 * "merely slow to wake", which left a player looking at an error on a server
 * nothing was waking.
 */

import { useEffect, useRef, useSyncExternalStore } from "react";
import { SERVER_URL } from "../game/online.js";

export type RecoveryState = "idle" | "waking" | "restarting" | "back";

const HEALTH_URL = SERVER_URL.replace(/^ws/, "http").replace(/\/+$/, "") + "/health";
const SITE = "https://playgreed.vercel.app";

/** Don't look into another failure this soon after the last. */
const AGAIN_MS = 10_000;
const POLL_MS = 4_000;
/** How often to have the site look again for the kind of failure only it can fix. */
const ASK_SITE_MS = 30_000;
/** A sleeping server is up in about half a minute, a redeployed one in two. */
const GIVE_UP_MS = { waking: 3 * 60_000, restarting: 6 * 60_000 };
/** Render can hold a request open without ever starting the server. */
const ANSWER_MS = 15_000;
const BACK_MS = 6_000;

let state: RecoveryState = "idle";
let running = false;
let lookedAt = -Infinity;
const watchers = new Set<() => void>();
const returns = new Set<() => void>();

function set(next: RecoveryState): void {
  state = next;
  for (const w of watchers) w();
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The desktop build is served from its own origin and has no functions there. */
function wakeUrl(): string {
  const web = /^https?:$/.test(location.protocol) && location.hostname !== "tauri.localhost";
  return `${web ? "" : SITE}/api/wake-server`;
}

/** What the site makes of the server; "offline" when not even the site answers. */
async function serverStatus(): Promise<string> {
  let res: Response;
  try {
    res = await fetch(wakeUrl(), { cache: "no-store" });
  } catch {
    return "offline";
  }
  try {
    return ((await res.json()) as { status?: string }).status ?? "down";
  } catch {
    return "down";
  }
}

/** Asked from here, not through the site: it is this player's requests that must get in. */
async function answering(): Promise<boolean> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), ANSWER_MS);
  try {
    return (await fetch(HEALTH_URL, { cache: "no-store", signal: stop.signal })).ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function recover(): Promise<void> {
  let status = await serverStatus();
  // The player's own connection, which has its message already.
  if (status === "offline") return;
  const started = Date.now();
  let asked = started;
  for (;;) {
    if (await answering()) break;
    const next = status === "restarting" || state === "restarting" ? "restarting" : "waking";
    if (next !== state) set(next);
    if (Date.now() - started > GIVE_UP_MS[next]) return set("idle");
    await wait(POLL_MS);
    if (Date.now() - asked >= ASK_SITE_MS) {
      asked = Date.now();
      status = await serverStatus();
    }
  }
  // A passing blip was never announced, so neither is its end.
  const announced = state !== "idle";
  if (announced) set("back");
  for (const retry of [...returns]) retry();
  if (!announced) return;
  await wait(BACK_MS);
  set("idle");
}

/** Call when a request or a socket never got through to the server at all. */
export function reportUnreachable(): void {
  if (running || typeof navigator === "undefined" || navigator.onLine === false) return;
  // A server on this machine is a developer's, and theirs to start.
  if (/^wss?:\/\/(localhost|127\.|\[::1\])/.test(SERVER_URL)) return;
  if (Date.now() - lookedAt < AGAIN_MS) return;
  running = true;
  void recover().finally(() => {
    running = false;
    lookedAt = Date.now();
  });
}

/** Follow it outside React: each change of state, and each time to try again. */
export function onRecovery(changed: (now: RecoveryState) => void, retry: () => void): void {
  watchers.add(() => changed(state));
  returns.add(retry);
}

export function useServerRecovery(): RecoveryState {
  return useSyncExternalStore(
    (onChange) => {
      watchers.add(onChange);
      return () => watchers.delete(onChange);
    },
    () => state,
  );
}

/** True while the server is on its way, when a failure it caused is not worth showing. */
export function useServerComing(): boolean {
  const now = useServerRecovery();
  return now === "waking" || now === "restarting";
}

/** Run `retry` once the server answers again. Always the latest one. */
export function useServerBack(retry: () => void): void {
  const latest = useRef(retry);
  latest.current = retry;
  useEffect(() => {
    const run = () => latest.current();
    returns.add(run);
    return () => {
      returns.delete(run);
    };
  }, []);
}
