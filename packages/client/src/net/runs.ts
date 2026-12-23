/** A finished challenge run: its recap, and playing one back. */

import type { ReplayFrame } from "@greed/core";
import type { RunRecap } from "@greed/bots";
import { ApiError, api } from "./auth.js";

export type ChallengeKind = "daily" | "weekly";

export interface RunReplay {
  username: string;
  dice: string;
  score: number;
  frames: ReplayFrame[];
}

/** The run just finished, summed up; null when there is none, or on a server too old to say. */
export async function fetchRecap(kind: ChallengeKind): Promise<RunRecap | null> {
  try {
    return (await api<{ recap: RunRecap | null }>(`/api/recap?kind=${kind}`, { auth: true })).recap;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

/** A run to play back: one on a board, your own last weekly attempt, or a shared link. */
export type WatchedRun =
  | {
      kind: ChallengeKind;
      /** The day, or the week's Monday. */
      period: string;
      username: string;
    }
  | { last: true; username: string }
  | { shared: string };

export function fetchReplay(run: WatchedRun): Promise<RunReplay> {
  if ("shared" in run) return api(`/api/shared-run?${new URLSearchParams({ id: run.shared })}`);
  if ("last" in run) return api("/api/weekly/last", { auth: true });
  return api(`/api/replay?${new URLSearchParams({ ...run })}`, { auth: true });
}

/** Make your last weekly attempt watchable by link, and return its id. */
export async function shareLastRun(): Promise<string> {
  return (await api<{ id: string }>("/api/weekly/share", { auth: true, body: {} })).id;
}
