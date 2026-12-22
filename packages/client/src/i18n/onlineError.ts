/**
 * The game server's refusals, in the player's language.
 *
 * The REST API sends a code with every error (see apiError.ts); the socket sends
 * only its English sentence, so those sentences are the key. One this build does
 * not know is shown as it came, which is still true.
 */

import type { MsgKey, Params } from "./i18n.js";

const KEYS: Record<string, MsgKey> = {
  "No room with that code.": "online.err.noRoom",
  "That game has already started.": "online.err.started",
  "That room is full.": "online.err.full",
  "Session expired.": "online.err.expired",
  "You are already at a table.": "online.err.seated",
  "Please log in again.": "err.auth.expired",
};

const WAIT = /^Give it (\d+)s before making another room\.$/;

export function onlineErrorText(
  t: (key: MsgKey, params?: Params) => string,
  message: string,
): string {
  const wait = WAIT.exec(message);
  if (wait) return t("online.err.wait", { s: Number(wait[1]) });
  const key = KEYS[message];
  return key ? t(key) : message;
}
