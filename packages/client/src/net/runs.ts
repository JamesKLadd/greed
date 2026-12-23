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

export function fetchReplay(
  kind: ChallengeKind,
  period: string,
  username: string,
): Promise<RunReplay> {
  const params = new URLSearchParams({ kind, period, username });
  return api(`/api/replay?${params}`, { auth: true });
}
