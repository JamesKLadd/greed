/**
 * Reminders on this device: asking for them, turning them off, and keeping the
 * server's copy of the subscription current.
 *
 * The browser owns the permission and the subscription; this only reads them,
 * so a switch in Settings can never say "on" about a device that is not.
 */

import { useCallback, useEffect, useState } from "react";
import { loadLocale } from "../i18n/i18n.js";
import { api, getToken } from "./auth.js";

/**
 * - `off` / `on`: can be switched.
 * - `blocked`: refused in the browser, and only its own settings can undo that.
 * - `install`: iPhone and iPad allow this only from the Home Screen.
 * - `unsupported`: not here at all (the desktop app, an old browser, dev).
 */
export type PushState = "off" | "on" | "blocked" | "install" | "unsupported";

interface PushEnv {
  worker: boolean;
  push: boolean;
  permission: NotificationPermission | null;
  ios: boolean;
  standalone: boolean;
}

function readEnv(): PushEnv {
  const nav = navigator as Navigator & { standalone?: boolean };
  return {
    worker: import.meta.env.PROD && "serviceWorker" in nav,
    push: "PushManager" in window && "Notification" in window,
    permission: "Notification" in window ? Notification.permission : null,
    // An iPad calls itself a Mac; only the touch points tell them apart.
    ios:
      /iPhone|iPad|iPod/.test(nav.userAgent) ||
      (nav.userAgent.includes("Macintosh") && nav.maxTouchPoints > 1),
    standalone: nav.standalone === true || matchMedia("(display-mode: standalone)").matches,
  };
}

export function pushState(env: PushEnv, subscribed: boolean): PushState {
  if (!env.worker) return "unsupported";
  if (!env.push || env.permission === null)
    return env.ios && !env.standalone ? "install" : "unsupported";
  if (env.permission === "denied") return "blocked";
  return env.permission === "granted" && subscribed ? "on" : "off";
}

/** Our worker, if it is running. `ready` alone never settles without one. */
async function worker(): Promise<ServiceWorkerRegistration | null> {
  if (!(await navigator.serviceWorker.getRegistration())) return null;
  return navigator.serviceWorker.ready;
}

const subscription = async () => (await worker())?.pushManager.getSubscription() ?? null;

export async function readPush(): Promise<PushState> {
  if (typeof window === "undefined") return "unsupported";
  const env = readEnv();
  if (pushState(env, true) !== "on") return pushState(env, false);
  return pushState(env, (await subscription()) !== null);
}

/** The server's key arrives as text; browsers want the bytes. */
export function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  const raw = atob(key.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

const register = (sub: PushSubscription) =>
  api("/api/push/device", { auth: true, body: { ...sub.toJSON(), locale: loadLocale() } });

export async function enablePush(): Promise<PushState> {
  // Asked first and on its own: Safari only shows the question while the tap
  // that caused it is still fresh.
  if ((await Notification.requestPermission()) !== "granted") return readPush();
  const [reg, { key }] = await Promise.all([worker(), api<{ key: string }>("/api/push/key")]);
  if (!reg) return "unsupported";
  let sub = await reg.pushManager.getSubscription();
  sub ??= await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: keyBytes(key),
  });
  try {
    await register(sub);
  } catch (err) {
    // Not one the server knows about, so it must not look switched on.
    await sub.unsubscribe();
    throw err;
  }
  return "on";
}

export async function disablePush(): Promise<PushState> {
  const sub = await subscription();
  if (sub) {
    // Ending it here is what stops them. The server is told so that it forgets
    // now rather than the next time it tries, and may be out of reach.
    await sub.unsubscribe();
    await api("/api/push/remove", { auth: true, body: { endpoint: sub.endpoint } }).catch(() => {});
  }
  return "off";
}

/**
 * Ask the server to send this device one now. Registers it again first, so a
 * device the server had lost track of is put right rather than reported.
 */
export async function testPush(): Promise<boolean> {
  const sub = await subscription();
  if (!sub) return false;
  await register(sub);
  const body = { endpoint: sub.endpoint };
  return (await api<{ sent: boolean }>("/api/push/test", { auth: true, body })).sent;
}

/** Signed out: the next person to use this device must not get their reminders. */
export function dropPush(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  void subscription()
    .then((sub) => sub?.unsubscribe())
    .catch(() => {});
}

/** Tell the server again, so it follows a change of language or a new address. */
export async function refreshPush(): Promise<void> {
  try {
    if (!getToken() || (await readPush()) !== "on") return;
    const sub = await subscription();
    if (sub) await register(sub);
  } catch {
    /* the last registration still stands */
  }
}

/** The switch: null until the browser has been asked. */
export function usePush() {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let live = true;
    readPush().then(
      (s) => live && setState(s),
      () => live && setState("unsupported"),
    );
    return () => {
      live = false;
    };
  }, []);
  const turn = useCallback((on: boolean) => {
    setBusy(true);
    setError(null);
    (on ? enablePush() : disablePush()).then(setState, setError).finally(() => setBusy(false));
  }, []);
  return { state, busy, error, turn };
}
