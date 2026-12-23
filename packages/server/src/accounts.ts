import { loginAllowed, loginFailed, loginSucceeded } from "./rate-limit.js";
import {
  cleanAdventProgress,
  cleanBetaIdentity,
  mergeAdventProgress,
  type AdventProgress,
  type BetaIdentity,
} from "@greed/protocol";
/**
 * Account operations: sign up, log in, verify email, reset password, and the
 * per-user profile (stats / achievements / equipped cosmetics) that syncs across
 * devices. The client still COMPUTES progression locally; the server just stores
 * a Profile snapshot and merges writes MONOTONICALLY (max of cumulative counters,
 * union of achievements) so re-syncing or a second device can never inflate or
 * roll back a stat.
 */

import { BEST_TOTAL_CEILING, hasProfanity, holidayOfChallenge, holidayTrophy } from "@greed/core";
import { query } from "./db.js";
import {
  forgetSessionCurrency,
  hashPassword,
  hashToken,
  newSingleUseToken,
  signSession,
  verifyPassword,
} from "./auth.js";
import { sendResetEmail, sendVerifyEmail, emailEnabled, verificationRequired } from "./email.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The stats blob synced per account. Mirrors the client's `Profile`. */
export interface StoredProfile {
  gamesPlayed: number;
  wins: number;
  currentStreak: number;
  bestStreak: number;
  bestTurn: number;
  bestTotal: number;
  totalBanks: number;
  totalBankedPoints: number;
  hotDiceTotal: number;
  /** Daily challenges won outright. Derived server-side (see daily.ts) and
   *  kept here so it travels with the profile like any other career stat. */
  dailyWins: number;
  /** Weekly challenges won outright — the same, from weekly.ts. Optional so a
   *  profile stored before the weekly existed still normalizes. */
  weeklyWins?: number;
  achievements: string[];
  dice: string;
  table: string;
  /** Optional so profiles stored before avatars existed still normalize. */
  avatar?: string;
  visualBeta?: BetaIdentity;
  /** Advent doors opened per December; merged by the higher count per year. */
  advent?: AdventProgress;
  /**
   * Cosmetics given to this account by hand (cosmetic_gifts), unlocked with
   * no badge behind them. Server-owned: laid over the profile by
   * withChallengeWins on the way in and out, so anything a client sends here
   * is replaced.
   */
  gifts?: string[];
}

export interface PublicUser {
  id: string;
  email: string;
  username: string;
  emailVerified: boolean;
  createdAt: string;
}

export interface AuthResult {
  token: string;
  user: PublicUser;
  profile: StoredProfile;
  /** Whether a verification email was actually delivered (vs. logged in dev). */
  emailSent: boolean;
}

interface UserRow {
  id: string;
  email: string;
  username: string;
  password_hash: string;
  email_verified: boolean;
  profile: Partial<StoredProfile> | null;
  created_at: Date;
}

/**
 * A validation / conflict failure the HTTP layer maps to a status code.
 *
 * Carries a stable `code` alongside the message. Every one of these is shown to
 * a player verbatim, and every one of them is English — so a French player who
 * mistyped their password read about it in English. The client translates by
 * code and falls back to this message for a code it does not know, which is
 * also what keeps the few minutes after a release working, when the client is
 * the newer half and may meet a code that predates it, or the older half and
 * meet one that postdates it.
 */
export class AccountError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "AccountError";
  }
}

// ---------------------------------------------------------------------------
// Profile helpers
// ---------------------------------------------------------------------------

export function emptyProfile(): StoredProfile {
  return {
    gamesPlayed: 0,
    wins: 0,
    currentStreak: 0,
    bestStreak: 0,
    bestTurn: 0,
    bestTotal: 0,
    totalBanks: 0,
    totalBankedPoints: 0,
    hotDiceTotal: 0,
    dailyWins: 0,
    weeklyWins: 0,
    achievements: [],
    dice: "ivory",
    table: "classic",
    avatar: "",
  };
}

function normalizeProfile(raw: Partial<StoredProfile> | null): StoredProfile {
  const base = emptyProfile();
  if (!raw || typeof raw !== "object") return base;
  return {
    ...base,
    ...raw,
    visualBeta: cleanBetaIdentity(raw.visualBeta),
    advent: cleanAdventProgress(raw.advent),
    achievements: Array.isArray(raw.achievements)
      ? raw.achievements.filter((a): a is string => typeof a === "string")
      : [],
  };
}

/**
 * Ceilings for the figures a profile carries.
 *
 * A profile is a player's own record of their own play, offline games included,
 * so the server cannot verify it — and for a long time it did not bound it
 * either: 999,999,999 wins went in and, because the merge only ever takes the
 * maximum, could never come back out. The boards no longer read this (see
 * career_stats), but the Stats screen and a player's public profile still do,
 * and neither should be able to show a number no amount of dice could produce.
 *
 * Set well above anything a real player will reach. They are a sanity rail, not
 * a target.
 */
const PROFILE_CEILINGS: Record<string, number> = {
  gamesPlayed: 1_000_000,
  wins: 1_000_000,
  currentStreak: 10_000,
  bestStreak: 10_000,
  bestTurn: 20_000,
  totalBanks: 10_000_000,
  totalBankedPoints: 1_000_000_000,
  hotDiceTotal: 1_000_000,
  dailyWins: 100_000,
  weeklyWins: 100_000,
};

/**
 * Achievement ids, bounded.
 *
 * Which achievements a player has is computed on their own device — the server
 * has no way to check it and does not try. What it can insist on is that the
 * list stays a list of ids: the union used to take any string at all, and it
 * accumulated across every sync, so the array was an unbounded place to keep
 * whatever you wanted. 400 invented ids went in and stayed there.
 *
 * The cap is well above the number of achievements the game has (33), so it
 * only ever bites on something that was never an achievement.
 */
const MAX_ACHIEVEMENTS = 200;
const ACHIEVEMENT_ID = /^[a-z0-9-]{1,40}$/;

function boundedAchievements(ids: string[]): string[] {
  const kept: string[] = [];
  for (const id of new Set(ids)) {
    if (typeof id === "string" && ACHIEVEMENT_ID.test(id)) kept.push(id);
    if (kept.length >= MAX_ACHIEVEMENTS) break;
  }
  return kept;
}

/** A stored figure: finite, whole, not negative, and under its ceiling. */
function bounded(field: string, value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(
    PROFILE_CEILINGS[field] ?? Number.MAX_SAFE_INTEGER,
    Math.max(0, Math.round(value)),
  );
}

/** Merge an incoming snapshot into the stored one without ever losing progress:
 * cumulative counters and bests take the maximum; achievements union; the live
 * streak and equipped cosmetics take the incoming (most recent) value. Every
 * figure is bounded on the way through — see PROFILE_CEILINGS. */
export function mergeProfile(existing: StoredProfile, incoming: StoredProfile): StoredProfile {
  const visualBeta =
    cleanBetaIdentity(incoming.visualBeta) ?? cleanBetaIdentity(existing.visualBeta);
  const achievements = boundedAchievements([...existing.achievements, ...incoming.achievements]);
  if (visualBeta && !achievements.includes(visualBeta.badge)) visualBeta.badge = "";
  const max = (field: string, a: number, b: number) => bounded(field, Math.max(a || 0, b || 0));
  /**
   * The one figure that is checked rather than simply kept.
   *
   * Everything else on this profile is bounded by the dice, but Best Total was
   * bounded by the goal — a setting — so a local game to 50,000 posted a career
   * best no standard game could approach. Clients only record it from a game at
   * the standard goal now, and this is what makes that stick: the merge is
   * monotonic, so without it one old client with the old number in localStorage
   * would push it straight back up after every clean-up.
   */
  const total = Math.max(existing.bestTotal || 0, incoming.bestTotal || 0);
  return {
    gamesPlayed: max("gamesPlayed", existing.gamesPlayed, incoming.gamesPlayed),
    wins: max("wins", existing.wins, incoming.wins),
    currentStreak: bounded("currentStreak", incoming.currentStreak ?? existing.currentStreak),
    bestStreak: max("bestStreak", existing.bestStreak, incoming.bestStreak),
    bestTurn: max("bestTurn", existing.bestTurn, incoming.bestTurn),
    bestTotal: total > BEST_TOTAL_CEILING || !Number.isFinite(total) ? 0 : Math.round(total),
    totalBanks: max("totalBanks", existing.totalBanks, incoming.totalBanks),
    totalBankedPoints: max(
      "totalBankedPoints",
      existing.totalBankedPoints,
      incoming.totalBankedPoints,
    ),
    hotDiceTotal: max("hotDiceTotal", existing.hotDiceTotal, incoming.hotDiceTotal),
    // NOT merged: the server owns these and overlays them from career_stats
    // (see withChallengeWins). Taking the maximum of what a client reported is
    // how a figure the server had lowered came straight back up again.
    dailyWins: existing.dailyWins,
    weeklyWins: existing.weeklyWins ?? 0,
    achievements,
    dice: incoming.dice || existing.dice,
    table: incoming.table || existing.table,
    avatar: incoming.avatar || existing.avatar || "",
    visualBeta,
    advent: mergeAdventProgress(existing.advent, incoming.advent),
  };
}

function publicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    email: row.email,
    username: row.username,
    emailVerified: row.email_verified,
    createdAt: row.created_at.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,14}[a-zA-Z0-9]$/; // 3–16 chars

export function normalizeEmail(email: unknown): string {
  if (typeof email !== "string" || !EMAIL_RE.test(email.trim()) || email.length > 254) {
    throw new AccountError(400, "Enter a valid email address.", "email.invalid");
  }
  return email.trim().toLowerCase();
}

export function validateUsername(username: unknown): string {
  if (typeof username !== "string")
    throw new AccountError(400, "Enter a username.", "username.missing");
  const u = username.trim();
  if (!USERNAME_RE.test(u)) {
    throw new AccountError(
      400,
      "Username must be 3–16 characters: letters, numbers, hyphen or underscore.",
    );
  }
  if (hasProfanity(u))
    throw new AccountError(400, "Please choose a different username.", "username.rejected");
  return u;
}

/**
 * Passwords nobody should be allowed to choose.
 *
 * Length with no composition rules is the current advice, and it comes paired
 * with the half that was missing: a list of the passwords that actually get
 * tried. Held folded (lower-cased, digits and symbols stripped) so "P@ssw0rd!"
 * and "password" are the same entry, which is how they are to an attacker.
 */
const COMMON_PASSWORDS = new Set([
  "password",
  "passwort",
  "passord",
  "qwerty",
  "qwertyuiop",
  "asdfghjkl",
  "abcdef",
  "abcdefg",
  "letmein",
  "welcome",
  "monkey",
  "dragon",
  "football",
  "baseball",
  "sunshine",
  "princess",
  "iloveyou",
  "admin",
  "administrator",
  "login",
  "master",
  "superman",
  "trustno",
  "whatever",
  "starwars",
  "computer",
  "michael",
  "jennifer",
  "jordan",
  "shadow",
  "freedom",
  "hunter",
  "greed",
  "greedgame",
  "dice",
  "diceroll",
]);

/** Fold a password the way the list is held: letters only, lower case. */
function foldPassword(p: string): string {
  return p.toLowerCase().replace(/[^a-z]/g, "");
}

function validatePassword(password: unknown): string {
  if (typeof password !== "string" || password.length < 8) {
    throw new AccountError(400, "Password must be at least 8 characters.", "password.short");
  }
  if (password.length > 200) throw new AccountError(400, "Password is too long.", "password.long");
  const folded = foldPassword(password);
  // Runs of one character, and the digits-only passwords, never survive folding
  // into something meaningful — so check the raw shape for those.
  if (/^(.)\1*$/.test(password) || /^[0-9]+$/.test(password)) {
    throw new AccountError(400, "Please choose a less predictable password.", "password.weak");
  }
  if (
    COMMON_PASSWORDS.has(folded) ||
    (folded.length >= 4 && COMMON_PASSWORDS.has(folded.slice(0, -1)))
  ) {
    throw new AccountError(
      400,
      "That password is too common — please choose another.",
      "password.common",
    );
  }
  return password;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

const VERIFY_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const RESET_TTL_MS = 60 * 60 * 1000; // 1h

function appUrl(): string {
  return (process.env.APP_URL || "http://localhost:5173").replace(/\/+$/, "");
}

async function findByEmailOrUsername(login: string): Promise<UserRow | null> {
  const { rows } = await query<UserRow>(
    `SELECT * FROM users WHERE lower(email) = lower($1) OR lower(username) = lower($1) LIMIT 1`,
    [login],
  );
  return rows[0] ?? null;
}

/** Is this username free? (Used by the live availability check on signup.) */
export async function usernameAvailable(username: string): Promise<boolean> {
  const u = validateUsername(username);
  const { rows } = await query(`SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1`, [
    u,
  ]);
  return rows.length === 0;
}

async function issueVerifyToken(userId: string): Promise<string> {
  const { raw, hash } = newSingleUseToken();
  await query(
    `INSERT INTO auth_tokens (token_hash, user_id, kind, expires_at) VALUES ($1, $2, 'verify', $3)`,
    [hash, userId, new Date(Date.now() + VERIFY_TTL_MS)],
  );
  return raw;
}

export async function signup(input: {
  email: unknown;
  username: unknown;
  password: unknown;
}): Promise<AuthResult> {
  const email = normalizeEmail(input.email);
  const username = validateUsername(input.username);
  const password = validatePassword(input.password);

  // Pre-check for friendlier errors than a raw unique-constraint violation.
  const existing = await query(
    `SELECT lower(email) = $1 AS email_taken, lower(username) = lower($2) AS name_taken
       FROM users WHERE lower(email) = $1 OR lower(username) = lower($2)`,
    [email, username],
  );
  for (const r of existing.rows as { email_taken: boolean; name_taken: boolean }[]) {
    // A taken USERNAME is safe to name: the game already answers that question
    // on the signup form, and a username is public on every leaderboard.
    if (r.name_taken) throw new AccountError(409, "That username is taken.", "username.taken");
    // A taken EMAIL is not. Saying so turns signup into a way to ask whether
    // any given address has an account here, which is nobody's business. The
    // person who owns it can find out the way they are supposed to, by
    // resetting their password.
    if (r.email_taken) {
      throw new AccountError(
        409,
        "That email can't be used to sign up. If you already have an account, log in or reset your password.",
        "signup.emailUnavailable",
      );
    }
  }

  const passwordHash = await hashPassword(password);
  // With verification switched off there is no way for anyone to ever confirm an
  // address, so accounts start verified rather than stranded in a state that
  // can't be left. Turning verification back on only affects accounts made after.
  const startsVerified = !verificationRequired();
  let rows: UserRow[];
  try {
    ({ rows } = await query<UserRow>(
      `INSERT INTO users (email, username, password_hash, profile, email_verified)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [email, username, passwordHash, JSON.stringify(emptyProfile()), startsVerified],
    ));
  } catch (err) {
    // Lost a race against a concurrent signup on the unique index.
    if ((err as { code?: string }).code === "23505") {
      throw new AccountError(409, "That email or username is already taken.", "signup.taken");
    }
    throw err;
  }
  const user = rows[0];

  if (verificationRequired()) {
    const rawToken = await issueVerifyToken(user.id);
    await sendVerifyEmail(user.email, user.username, `${appUrl()}/?verify=${rawToken}`);
  }

  return {
    token: await signSession({ sub: user.id, username: user.username }),
    user: publicUser(user),
    profile: await withChallengeWins(user.id, normalizeProfile(user.profile)),
    emailSent: verificationRequired() && emailEnabled(),
  };
}

/**
 * A real bcrypt hash of a value nobody knows, compared against when no account
 * was found.
 *
 * Without it, a login for an address with no account skipped the hash entirely
 * and answered in about 2ms where a real one took 90 — which is a reliable way
 * to ask the server whether any given email has a Greed account. Both paths now
 * do the same work.
 */
const DECOY_HASH = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

export async function login(input: { login: unknown; password: unknown }): Promise<AuthResult> {
  if (typeof input.login !== "string" || typeof input.password !== "string") {
    throw new AccountError(400, "Enter your email/username and password.", "login.missing");
  }
  const user = await findByEmailOrUsername(input.login.trim());
  // By account, so its email and its username are one target and not two; a name
  // nobody has is counted just the same, or the refusal would say who exists.
  const target = user?.id ?? input.login.trim().toLowerCase().slice(0, 254);
  if (!loginAllowed(target)) {
    throw new AccountError(
      429,
      "Too many attempts. Please wait a moment and try again.",
      "rate.limited",
    );
  }
  // Always hash, even when there is nothing to compare against.
  const ok = await verifyPassword(input.password, user ? user.password_hash : DECOY_HASH);
  if (!user || !ok) {
    loginFailed(target);
    throw new AccountError(401, "Incorrect email/username or password.", "login.bad");
  }
  loginSucceeded(target);

  return {
    token: await signSession({ sub: user.id, username: user.username }),
    user: publicUser(user),
    profile: await withChallengeWins(user.id, normalizeProfile(user.profile)),
    emailSent: false,
  };
}

/** Confirm an email-verification token. Returns true if it verified an account. */
export async function verifyEmail(rawToken: unknown): Promise<boolean> {
  if (typeof rawToken !== "string" || !rawToken) return false;
  const { rows } = await query<{ user_id: string }>(
    `DELETE FROM auth_tokens
       WHERE token_hash = $1 AND kind = 'verify' AND expires_at > now()
       RETURNING user_id`,
    [hashToken(rawToken)],
  );
  if (rows.length === 0) return false;
  await query(`UPDATE users SET email_verified = true, updated_at = now() WHERE id = $1`, [
    rows[0].user_id,
  ]);
  return true;
}

/** Re-issue and send a verification email for the signed-in user. No-op (with a
 * flag) if the account is already verified. */
export async function resendVerification(
  userId: string,
): Promise<{ emailSent: boolean; alreadyVerified: boolean }> {
  const { rows } = await query<UserRow>(`SELECT * FROM users WHERE id = $1 LIMIT 1`, [userId]);
  const user = rows[0];
  if (!user) throw new AccountError(404, "Account not found.", "account.missing");
  // Nothing to confirm when verification is switched off.
  if (!verificationRequired()) return { emailSent: false, alreadyVerified: true };
  if (user.email_verified) return { emailSent: false, alreadyVerified: true };
  // Drop any outstanding verify tokens so only the newest link works.
  await query(`DELETE FROM auth_tokens WHERE user_id = $1 AND kind = 'verify'`, [user.id]);
  const raw = await issueVerifyToken(user.id);
  await sendVerifyEmail(user.email, user.username, `${appUrl()}/?verify=${raw}`);
  return { emailSent: emailEnabled(), alreadyVerified: false };
}

/** Start a password reset. Always resolves (never reveals whether the email
 * exists); sends a reset link only when the account is real. */
export async function requestReset(email: unknown): Promise<{ emailSent: boolean }> {
  let normalized: string;
  try {
    normalized = normalizeEmail(email);
  } catch {
    return { emailSent: false };
  }
  const { rows } = await query<UserRow>(`SELECT * FROM users WHERE lower(email) = $1 LIMIT 1`, [
    normalized,
  ]);
  const user = rows[0];
  if (user) {
    const { raw, hash } = newSingleUseToken();
    await query(
      `INSERT INTO auth_tokens (token_hash, user_id, kind, expires_at) VALUES ($1, $2, 'reset', $3)`,
      [hash, user.id, new Date(Date.now() + RESET_TTL_MS)],
    );
    await sendResetEmail(user.email, user.username, `${appUrl()}/?reset=${raw}`);
  }
  return { emailSent: emailEnabled() };
}

/** Complete a password reset with a valid token. */
export async function resetPassword(rawToken: unknown, newPassword: unknown): Promise<AuthResult> {
  const password = validatePassword(newPassword);
  if (typeof rawToken !== "string" || !rawToken) {
    throw new AccountError(400, "This reset link is invalid or has expired.", "reset.badLink");
  }
  const { rows } = await query<{ user_id: string }>(
    `DELETE FROM auth_tokens
       WHERE token_hash = $1 AND kind = 'reset' AND expires_at > now()
       RETURNING user_id`,
    [hashToken(rawToken)],
  );
  if (rows.length === 0) {
    throw new AccountError(400, "This reset link is invalid or has expired.", "reset.badLink");
  }
  const userId = rows[0].user_id;
  const passwordHash = await hashPassword(password);
  // Moving sessions_valid_from is what actually signs the other devices out.
  // Resetting a password is the one thing a person does when they think
  // somebody else is in their account, and it used to leave every token
  // already issued working for the rest of its thirty days.
  const updated = await query<UserRow>(
    `UPDATE users
        SET password_hash = $1, sessions_valid_from = now(), updated_at = now()
      WHERE id = $2 RETURNING *`,
    [passwordHash, userId],
  );
  forgetSessionCurrency(userId);
  // Invalidate any other outstanding reset tokens for this user.
  await query(`DELETE FROM auth_tokens WHERE user_id = $1 AND kind = 'reset'`, [userId]);
  const user = updated.rows[0];
  return {
    token: await signSession({ sub: user.id, username: user.username }),
    user: publicUser(user),
    profile: await withChallengeWins(user.id, normalizeProfile(user.profile)),
    emailSent: false,
  };
}

/**
 * Put the server's own win counts onto a profile, whatever it was carrying.
 *
 * `dailyWins` and `weeklyWins` ride along with the profile so the Stats screen
 * can show them, but they are not the player's figures to report: only the
 * server can see where everyone else finished. They live in `career_stats`,
 * which is what the leaderboards rank and what the challenge screens read — and
 * a profile that carried its own copy made a third and fourth answer to one
 * question. A player reading four wins on one screen and six on another is
 * exactly what that produced.
 *
 * Overlaid on the way out AND on the way in, so a client cannot push one up:
 * the profile merge is monotonic by design, which is right for a figure the
 * player owns and wrong for one they do not.
 */
async function withChallengeWins(userId: string, profile: StoredProfile): Promise<StoredProfile> {
  const [{ rows }, trophies, gifts] = await Promise.all([
    query<{ daily_wins: number; weekly_wins: number }>(
      `SELECT daily_wins, weekly_wins FROM career_stats WHERE user_id = $1`,
      [userId],
    ),
    holidayTrophies(userId),
    query<{ cosmetic: string }>(
      `SELECT cosmetic FROM cosmetic_gifts WHERE user_id = $1 ORDER BY granted_at, cosmetic`,
      [userId],
    ),
  ]);
  return {
    ...profile,
    dailyWins: Number(rows[0]?.daily_wins ?? 0),
    weeklyWins: Number(rows[0]?.weekly_wins ?? 0),
    // Added, never taken away: a trophy is a closed period's result, and those
    // stand (CLAUDE.md). Added to the achievements a client already reported,
    // so the badge and the gold dice it unlocks arrive with the profile.
    achievements: boundedAchievements([...trophies, ...profile.achievements]),
    gifts: gifts.rows.map((r) => r.cosmetic),
  };
}

/**
 * The holiday trophies a player has won: one per holiday whose Daily (played on
 * the day) or Weekly (the week around it) they won outright. Read from
 * challenge_wins, the permanent ledger of who won each closed period, so a
 * trophy can neither be claimed by a client nor lost when the runs behind it
 * are pruned.
 */
export async function holidayTrophies(userId: string): Promise<string[]> {
  const { rows } = await query<{ kind: string; period: string }>(
    `SELECT kind, period::text AS period FROM challenge_wins WHERE user_id = $1`,
    [userId],
  );
  const won = new Set<string>();
  for (const { kind, period } of rows) {
    const holiday = kind === "daily" || kind === "weekly" ? holidayOfChallenge(kind, period) : null;
    if (holiday) won.add(holidayTrophy(holiday));
  }
  return [...won];
}

export async function getAccount(
  userId: string,
): Promise<{ user: PublicUser; profile: StoredProfile } | null> {
  const { rows } = await query<UserRow>(`SELECT * FROM users WHERE id = $1 LIMIT 1`, [userId]);
  const user = rows[0];
  if (!user) return null;
  return {
    user: publicUser(user),
    profile: await withChallengeWins(userId, normalizeProfile(user.profile)),
  };
}

/**
 * Permanently delete an account.
 *
 * The password is re-checked even though the caller already holds a valid
 * session: a session can be a borrowed phone or a tab left open, and this is
 * the one action with nothing to undo it. Everything the account owns goes with
 * it — every table referencing users(id) does so ON DELETE CASCADE, so the
 * single statement below also takes the auth tokens, daily-challenge runs and
 * friendships (in both directions).
 *
 * Local device stats are deliberately NOT touched: they live in the browser,
 * they predate the account, and destroying them was not what was asked for.
 */
export async function deleteAccount(userId: string, password: unknown): Promise<void> {
  if (typeof password !== "string" || password.length === 0) {
    throw new AccountError(
      400,
      "Enter your password to delete your account.",
      "delete.needPassword",
    );
  }
  const { rows } = await query<UserRow>(`SELECT * FROM users WHERE id = $1 LIMIT 1`, [userId]);
  const user = rows[0];
  if (!user) throw new AccountError(404, "Account not found.", "account.missing");
  if (!(await verifyPassword(password, user.password_hash))) {
    throw new AccountError(401, "That password is incorrect.", "password.wrong");
  }
  await query(`DELETE FROM users WHERE id = $1`, [userId]);
  // The row is gone, so any cached "this session is fine" answer for it must go
  // too — otherwise the deleted account's token keeps working for a few seconds.
  forgetSessionCurrency(userId);
}

/** Store a profile snapshot for a user, merged monotonically with what's saved. */
export async function saveProfile(
  userId: string,
  incoming: Partial<StoredProfile> | null,
): Promise<StoredProfile> {
  const { rows } = await query<{ profile: Partial<StoredProfile> | null }>(
    `SELECT profile FROM users WHERE id = $1 LIMIT 1`,
    [userId],
  );
  if (rows.length === 0) throw new AccountError(404, "Account not found.", "account.missing");
  const merged = await withChallengeWins(
    userId,
    mergeProfile(normalizeProfile(rows[0].profile), normalizeProfile(incoming)),
  );
  await query(`UPDATE users SET profile = $1, updated_at = now() WHERE id = $2`, [
    JSON.stringify(merged),
    userId,
  ]);
  return merged;
}
