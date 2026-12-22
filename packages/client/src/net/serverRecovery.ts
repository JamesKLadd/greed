/**
 * What the game does when it cannot reach the server.
 *
 * Render occasionally fails to wake the sleeping server and then refuses every
 * request until it is redeployed. `/api/wake-server` on the site's own host can
 * tell that failure from an ordinary one and start the redeploy; this asks it
 * to, tells the player what is going on, and lets the screens that failed know
 * when to try again.
 *
 * Only a RESTART is announced. Being offline, or a server that is merely slow
 * to wake, already has its own message wherever it was noticed.
 */

import { useEffect, useRef, useSyncExternalStore } from "react";
import { SERVER_URL } from "../game/online.js";

export type RecoveryState = "idle" | "restarting" | "back";

const HEALTH_URL = SERVER_URL.replace(/^ws/, "http").replace(/\/+$/, "") + "/health";
const SITE = "https://playgreed.vercel.app";

/** Don't ask about the same outage more than this often. */
const ASK_AGAIN_MS = 30_000;
const POLL_MS = 6_000;
/** A redeploy takes about two minutes; past this something else is wrong. */
const GIVE_UP_MS = 6 * 60_000;
const BACK_MS = 6_000;

let state: RecoveryState = "idle";
let running = false;
let askedAt = -Infinity;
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

async function serverStatus(): Promise<string> {
  try {
    const res = await fetch(wakeUrl(), { cache: "no-store" });
    return res.ok ? (((await res.json()) as { status?: string }).status ?? "down") : "down";
  } catch {
    return "down";
  }
}

async function answering(): Promise<boolean> {
  try {
    return (await fetch(HEALTH_URL, { cache: "no-store" })).ok;
  } catch {
    return false;
  }
}

async function recover(): Promise<void> {
  if ((await serverStatus()) !== "restarting") return;
  set("restarting");
  const started = Date.now();
  while (Date.now() - started < GIVE_UP_MS) {
    await wait(POLL_MS);
    if (!(await answering())) continue;
    set("back");
    for (const retry of [...returns]) retry();
    await wait(BACK_MS);
    break;
  }
  set("idle");
}

/** Call when a request or a socket never got through to the server at all. */
export function reportUnreachable(): void {
  if (running || typeof navigator === "undefined" || navigator.onLine === false) return;
  // A server on this machine is a developer's, and theirs to start.
  if (/^wss?:\/\/(localhost|127\.|\[::1\])/.test(SERVER_URL)) return;
  if (Date.now() - askedAt < ASK_AGAIN_MS) return;
  askedAt = Date.now();
  running = true;
  void recover().finally(() => {
    running = false;
  });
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

/** Run `retry` once the server is back after a restart. Always the latest one. */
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
