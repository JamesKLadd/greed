/**
 * Auth state for the whole app. Holds the signed-in account (if any), runs the
 * profile reconciliation on sign-in (merge local progress with the account so
 * nothing is lost), and exposes sign-up / log-in / log-out.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useServerBack } from "../net/serverRecovery.js";
import type { ReactNode } from "react";
import {
  ApiError,
  clearToken,
  fetchMe,
  getToken,
  login as apiLogin,
  pushProfile,
  setToken,
  signup as apiSignup,
  syncProfileUp,
  type AccountUser,
  type AuthResult,
} from "../net/auth.js";
import {
  loadProfile,
  mergeProfiles,
  replaceProfile,
  resetProfile,
  type Profile,
} from "./profile.js";
import {
  GIFT_PREFIX,
  announceHolidayGift,
  claimHolidayDice,
  holidayForTrophy,
} from "./holidayDice.js";
import { syncSteamAchievements } from "./steam.js";
import { dropPush, refreshPush } from "../net/push.js";
import { clearDeviceRollGames, flushRollUploads } from "./rollRecords.js";

type Status = "loading" | "anon" | "authed";

interface AuthContextValue {
  status: Status;
  user: AccountUser | null;
  /** Whether this server asks new accounts to confirm their email address. */
  verificationRequired: boolean;
  signup: (input: { email: string; username: string; password: string }) => Promise<void>;
  login: (input: { login: string; password: string }) => Promise<void>;
  logout: () => void;
  /** Replace the in-memory user (e.g. after a password reset that returns a session). */
  adopt: (result: AuthResult) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** Claim today's holiday dice for a sign-in; true when they are newly earned. */
function claimAtSignIn(): boolean {
  const gift = claimHolidayDice();
  if (gift) syncSteamAchievements([gift.id]);
  return gift !== null;
}

/** Reconcile local progress with the account's stored profile, keeping the best
 * of both, then adopt the reconciled profile locally and on the server. */
async function reconcileProfile(serverProfile: Profile): Promise<void> {
  const before = new Set(loadProfile().achievements);
  const giftsBefore = new Set(loadProfile().gifts ?? []);
  const merged = mergeProfiles(loadProfile(), serverProfile);
  replaceProfile(merged);
  try {
    const res = await pushProfile(merged);
    // Older servers omit presentation fields during a staggered deployment.
    replaceProfile({
      ...res.profile,
      visualBeta: res.profile.visualBeta ?? merged.visualBeta,
      advent: res.profile.advent ?? merged.advent,
      gifts: res.profile.gifts ?? merged.gifts,
    });
  } catch {
    /* offline is fine — local keeps the merged copy until the next sync */
  }
  announceTrophies(before);
  announceGifts(giftsBefore);
}

/**
 * A gifted cosmetic arrives with the account, like a trophy: anything this
 * device did not already hold is news. Queued as "gift:<id>" beside the
 * holiday popups, so two pieces of news never stack on screen.
 */
function announceGifts(before: Set<string>): void {
  for (const id of loadProfile().gifts ?? []) {
    if (!before.has(id)) announceHolidayGift(`${GIFT_PREFIX}${id}`);
  }
}

/**
 * A holiday trophy arrives with the account: the server grants it from the
 * wins ledger once the holiday's Daily or Weekly has closed, so the first a
 * player hears of it is the profile that comes back from a sync. Anything this
 * device did not already hold is news, and gets the holiday popup.
 */
function announceTrophies(before: Set<string>): void {
  const won = loadProfile().achievements.filter(
    (id) => !before.has(id) && holidayForTrophy(id) !== undefined,
  );
  if (won.length === 0) return;
  syncSteamAchievements(won);
  for (const id of won) announceHolidayGift(id);
}

/**
 * The last account this browser was signed in as, kept beside the token.
 *
 * The token alone was not enough to show a signed-in app: the account had to be
 * fetched before anything could be rendered, so every launch began signed out
 * and stayed that way until the server answered. On a host that sleeps when
 * idle, that answer can take the best part of a minute — and if it never came,
 * the token was thrown away and the player was asked to log in again. Caching
 * who they are means the session is restored from the device, and the network
 * is only asked to CONTRADICT it.
 */
const ME_KEY = "greed:me";

function cachedUser(): AccountUser | null {
  try {
    const raw = localStorage.getItem(ME_KEY);
    return raw ? (JSON.parse(raw) as AccountUser) : null;
  } catch {
    return null;
  }
}

function rememberUser(user: AccountUser | null): void {
  try {
    if (user) localStorage.setItem(ME_KEY, JSON.stringify(user));
    else localStorage.removeItem(ME_KEY);
  } catch {
    /* ignore storage failures */
  }
}

/**
 * Does this failure mean the session is genuinely no good?
 *
 * Only the server saying so. A network error, a timeout, a cold start, a 500 —
 * none of those are evidence about the token, and treating them as such is what
 * signed people out for having opened the game at the wrong moment.
 */
function sessionRejected(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.status === 403);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const restored = getToken() ? cachedUser() : null;
  // Signed in from the first frame when this device already knows who it is.
  const [status, setStatus] = useState<Status>(() =>
    getToken() ? (restored ? "authed" : "loading") : "anon",
  );
  const [user, setUser] = useState<AccountUser | null>(restored);
  // Defaults to false so no verification UI appears until the server says it
  // wants any — the wrong guess in that direction is harmless, the other way
  // round shows people a step that doesn't exist.
  const [verificationRequired, setVerificationRequired] = useState(false);

  // The server was stuck and has been restarted: if the session never got
  // confirmed, nothing else would try again until the next launch.
  const confirmed = useRef(false);
  const [attempt, setAttempt] = useState(0);
  useServerBack(() => {
    if (!confirmed.current) setAttempt((a) => a + 1);
  });

  // Confirm the session in the background and reconcile the profile. The screen
  // is already usable by now if this device remembered the account.
  useEffect(() => {
    if (!getToken()) return;
    let cancelled = false;
    // Signing in on a holiday earns its dice (holidayDice.ts), and both ways
    // in — this one and `adopt` — claim them either BEFORE the sign-in's
    // profile reconcile starts or AFTER it has finished, never during it. The
    // reconcile ends by replacing the local profile with the server's reply to
    // what it pushed, and a badge granted while that push was in flight is not
    // in the reply: it would be erased from the device the moment it was won.
    //
    // A remembered account is signed in from the first frame, so it claims now,
    // before the reconcile reads the local profile — which then carries the
    // badge up to the account with everything else, and a sleeping server
    // cannot hold up the popup.
    if (restored) claimAtSignIn();
    (async () => {
      try {
        const me = await fetchMe();
        if (cancelled) return;
        confirmed.current = true;
        setUser(me.user);
        rememberUser(me.user);
        setVerificationRequired(me.verificationRequired ?? false);
        setStatus("authed");
        await reconcileProfile(me.profile);
        // Not remembered: this is the moment of signing in, now settled.
        if (!restored && !cancelled && claimAtSignIn()) void syncProfileUp();
        // Solo games finished while signed out, offline or mid-deploy.
        if (!cancelled) void flushRollUploads();
      } catch (err) {
        if (cancelled) return;
        if (sessionRejected(err)) {
          // The server refused the token: that is a real sign-out.
          clearToken();
          rememberUser(null);
          setUser(null);
          setStatus("anon");
        } else if (!restored) {
          // Couldn't reach the server and nothing to fall back on. The token is
          // KEPT — it is probably fine, and the next launch will try again.
          setStatus("anon");
        }
        // Otherwise: stay signed in as the remembered account. Any call that
        // really needs the server will surface its own error.
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  const adopt = useCallback(async (result: AuthResult) => {
    setToken(result.token);
    setUser(result.user);
    rememberUser(result.user);
    setStatus("authed");
    await reconcileProfile(result.profile);
    if (claimAtSignIn()) void syncProfileUp();
    // A guest's solo games go to the account they just signed in to.
    void flushRollUploads();
  }, []);

  const signup = useCallback(
    async (input: { email: string; username: string; password: string }) => {
      await adopt(await apiSignup(input));
    },
    [adopt],
  );

  const login = useCallback(
    async (input: { login: string; password: string }) => {
      await adopt(await apiLogin(input));
    },
    [adopt],
  );

  const logout = useCallback(() => {
    clearToken();
    rememberUser(null);
    setUser(null);
    setStatus("anon");
    // Take the progress with it. Signing in MERGES whatever is on the device
    // into the account, which is how a guest keeps what they played before
    // signing up — but it also meant the next account created on this device
    // inherited the last one's career. Two people sharing a tablet, or one
    // person making a second account, ended up with the same stats. The
    // account's own copy is safe on the server, so signing back in restores it.
    resetProfile();
    clearDeviceRollGames();
    dropPush();
  }, []);

  // The server's copy of this device's reminders follows whoever is signed in,
  // and the language they last chose.
  const userId = user?.id;
  useEffect(() => {
    if (userId) void refreshPush();
  }, [userId]);

  const value = useMemo<AuthContextValue>(
    () => ({ status, user, verificationRequired, signup, login, logout, adopt }),
    [status, user, verificationRequired, signup, login, logout, adopt],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within an AuthProvider");
  return ctx;
}
