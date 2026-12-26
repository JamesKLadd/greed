/**
 * The daily challenge: one seeded run a day, ten turns, highest total.
 *
 * Your dice are yours: the seed comes from the day AND your account, so nobody
 * can play a route somebody else worked out — and the seed stays on the server,
 * which deals every throw. The run is claimed the moment it starts, so leaving
 * this screen and coming back resumes it rather than dealing a fresh board.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { DAILY_TURNS, dailyKey, msUntilNextDaily } from "@greed/core";
import { useServerBack, useServerComing } from "../net/serverRecovery.js";
import { ChallengeRun } from "../components/ChallengeRun.js";
import { ChallengePersonalBest } from "../components/ChallengePersonalBest.js";
import {
  fetchDaily,
  playDailyMove,
  resumeDaily,
  startDaily,
  type DailyEntry,
  type DailyRunView,
  type DailyStatus,
} from "../net/daily.js";
import {
  awardAchievement,
  DAILY_STREAK_BADGES,
  raiseBestTurn,
  setDailyWins,
  type Achievement,
} from "../game/profile.js";
import { syncSteamAchievements } from "../game/steam.js";
import { RollDataButton } from "../components/RollDataButton.js";
import { claimHolidayDice } from "../game/holidayDice.js";
import { claimAdventDoor } from "../game/adventClaim.js";
import { syncProfileUp } from "../net/auth.js";
import { fetchDailyBest } from "../net/leaderboards.js";

import { Button, Icon } from "../ui/index.js";
import { ChallengeAvatar } from "../components/ChallengeAvatar.js";
import { HolidayHallTag, hallRowClass } from "../components/HolidayHall.js";
import { useAuth } from "../game/auth.js";
import { ReminderOffer } from "../components/ReminderOffer.js";
import { RunRecap } from "../components/RunRecap.js";
import { RunReplay } from "../components/RunReplay.js";
import type { WatchedRun } from "../net/runs.js";
import { loadSettings } from "../game/settings.js";
import { useI18n } from "../i18n/i18n.js";
import {
  ChallengeClocks,
  ChallengeEntry,
  ChallengeEntryDetails,
  ChallengeStandings,
  WatchWinner,
} from "../components/ChallengeLobby.js";
import { apiErrorText } from "../i18n/apiError.js";
import { formatDay } from "../i18n/dates.js";
import type { MsgKey } from "../i18n/i18n.js";
import { DailyShareCard } from "../components/DailyShareCard.js";
import { recordGrowthEvent } from "../game/growth.js";
import { useChallengeStake } from "../game/challengeStake.js";
import { HolidayGift } from "../components/HolidayGift.js";
import { ChallengeStakeBanner } from "../components/ChallengeStakeBanner.js";
import {
  claimChallengeTurnAchievement,
  recordChallengeBestTurn,
} from "../game/challengeProfile.js";
import {
  improvesPersonalBest,
  readScoreBaseline,
  type ScoreBaseline,
} from "../game/challengeScoreFeedback.js";

interface DailyScreenProps {
  onBack: () => void;
  /** Open this player's roll statistics for the daily. */
  onRollData?: () => void;
  onSignIn: () => void;
  onCreateAccount?: () => void;
  onPractice: () => void;
  onWeekly: () => void;
  onFriends: () => void;
}

/** A failed move is reconciled with a read, never by repeating the move. */
const resumeRun = async () => (await resumeDaily()).run;
// Ancillary history cannot prevent a player from starting or resuming a run.
const readPersonalBest = () => readScoreBaseline(fetchDailyBest);

export function DailyScreen({
  onBack,
  onRollData,
  onSignIn,
  onCreateAccount,
  onPractice,
  onWeekly,
  onFriends,
}: DailyScreenProps) {
  const { t, n } = useI18n();
  const { status: authStatus, user } = useAuth();
  // Read per render, like the in-game shell, so a change in Settings takes
  // effect on the way back rather than on the next run.
  const { dice3d } = loadSettings();
  const [day, setDay] = useState(() => dailyKey());
  const [status, setStatus] = useState<DailyStatus | null>(null);
  const stake = useChallengeStake("daily", status?.day, user?.id);
  const [unlocked, setUnlocked] = useState<Achievement[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The position the server dealt, or null when no run is open. This is the
  // only handle on a run the client gets — there is no local game to fall back
  // on, by design.
  const [runView, setRunView] = useState<DailyRunView | null>(null);
  const [starting, setStarting] = useState(false);
  const personalBestBeforeRun = useRef<ScoreBaseline>(undefined);
  const [personalBestDay, setPersonalBestDay] = useState<string | null>(null);
  const requestSession = useRef(0);
  /** The board row being read in close-up, if any. */
  const [watching, setWatching] = useState<WatchedRun | null>(null);
  const [reading, setReading] = useState<(DailyEntry & { friendsRank?: boolean }) | null>(null);

  /**
   * Fold everything the daily can earn into the profile: the podium badge, the
   * streak badges, and the count of days won.
   *
   * The podium one used to be granted from where you stood the moment you
   * finished, which a board fills up over the course of its day — so playing in
   * the first hour after the reset placed you against almost nobody, and the
   * badge (and the laurel dice behind it) fell out of being early rather than
   * being good. It settles when the day does now, which means it can arrive on
   * a later visit than the run that earned it. The streak badges have the same
   * shape: the streak is the server's count of consecutive finished days, so
   * neither of these can be won by moving a clock.
   */
  const claim = useCallback((next: DailyStatus) => {
    const ids: string[] = [];
    if (next.eliteEarned) ids.push("daily-elite");
    for (const b of DAILY_STREAK_BADGES) {
      if (next.streak >= b.days) ids.push(b.id);
    }
    const won = ids.map(awardAchievement).filter((a): a is Achievement => a !== null);
    const turnAward = claimChallengeTurnAchievement(next.run?.bestTurn ?? 0);
    if (turnAward) won.push(turnAward);

    // The wins figure is the server's — only it can see where everyone else
    // finished. This is the local copy catching up, so the Stats screen agrees
    // now rather than after the next sign-in.
    const movedWins = setDailyWins(next.wins);

    if (won.length > 0) {
      setUnlocked((prev) => [...prev, ...won]);
      syncSteamAchievements(won.map((a) => a.id));
    }
    if (won.length > 0 || movedWins) void syncProfileUp();
  }, []);

  const load = useCallback(async () => {
    const session = requestSession.current;
    setLoading(true);
    setError(null);
    try {
      const [next, open, priorBest] = await Promise.all([
        fetchDaily(),
        resumeDaily(),
        readPersonalBest(),
      ]);
      if (session !== requestSession.current) return;
      personalBestBeforeRun.current = open.run?.complete ? undefined : priorBest;
      setStatus(next);
      setDay(next.day);
      setPersonalBestDay((previous) => (previous === next.day ? previous : null));
      // Yesterday's board may have closed since the last visit.
      claim(next);
      // A run left half-played picks up exactly where it was left.
      setRunView(open.run);
    } catch (err) {
      if (session === requestSession.current) setError(apiErrorText(t, err, "daily.loadFailed"));
    } finally {
      if (session === requestSession.current) setLoading(false);
    }
  }, [t, claim]);

  useEffect(() => {
    requestSession.current += 1;
    setPersonalBestDay(null);
    setStarting(false);
    personalBestBeforeRun.current = undefined;
    if (authStatus === "authed") void load();
    else {
      setLoading(false);
      setStatus(null);
      setRunView(null);
    }
    return () => {
      requestSession.current += 1;
    };
  }, [authStatus, user?.id, load]);

  // Restarted after failing to wake: pick up where the load gave out. A run on
  // screen reconciles itself (see ChallengeRun).
  const coming = useServerComing();
  useServerBack(() => {
    if (authStatus === "authed" && error && !runView && !loading && !starting) void load();
  });

  /** The run is over: the server already has the score, so just re-read it. */
  const onFinished = useCallback(
    async (final: DailyRunView | null) => {
      const session = requestSession.current;
      if (final?.complete) recordGrowthEvent("daily_completed");
      const improvedTurn = recordChallengeBestTurn(final);
      // A finished run is a game played, so on a holiday it earns the dice.
      const won = final?.complete
        ? [claimChallengeTurnAchievement(0), claimHolidayDice()].filter(
            (a): a is Achievement => a !== null,
          )
        : [];
      // And in December, the next advent door (advent.ts).
      if (final?.complete && claimAdventDoor()) void syncProfileUp();
      if (won.length > 0) {
        setUnlocked((prev) => [...prev, ...won]);
        syncSteamAchievements(won.map((a) => a.id));
      }
      if (improvedTurn || won.length > 0) void syncProfileUp();
      const newRecord =
        final?.complete &&
        improvesPersonalBest(final.state.players[0].total, personalBestBeforeRun.current);
      setLoading(true);
      setError(null);
      setRunView(null);
      try {
        const next = await fetchDaily();
        if (session !== requestSession.current) return;
        setStatus(next);
        setDay(next.day);
        // A midnight recovery can return tomorrow's lobby instead of this run.
        setPersonalBestDay(
          newRecord && next.day === day && next.run?.score === final?.state.players[0].total
            ? next.day
            : null,
        );
        // A turn banked in the run counts toward the career best like any other.
        // The server has already folded it into the account (see daily.ts); this
        // is the local copy catching up so the Stats screen agrees now rather
        // than after the next sign-in.
        const improved = next.run ? raiseBestTurn(next.run.bestTurn) : false;
        if (improved) void syncProfileUp();
        claim(next);
      } catch (err) {
        if (session === requestSession.current) setError(apiErrorText(t, err, "daily.loadFailed"));
      } finally {
        if (session === requestSession.current) setLoading(false);
      }
    },
    [t, claim, day],
  );

  /** Claim today's run. The server creates it, so this cannot be undone. */
  const begin = useCallback(async () => {
    const session = requestSession.current;
    setStarting(true);
    setError(null);
    try {
      const priorBest = await readPersonalBest();
      if (session !== requestSession.current) return;
      personalBestBeforeRun.current = priorBest;
      setPersonalBestDay(null);
      const next = await startDaily();
      if (session !== requestSession.current) return;
      setRunView(next);
      recordGrowthEvent("daily_started");
    } catch (err) {
      if (session === requestSession.current) setError(apiErrorText(t, err, "daily.loadFailed"));
    } finally {
      if (session === requestSession.current) setStarting(false);
    }
  }, [t]);

  const played = status?.run != null;
  // Watch every entry state, but let an in-flight run reconcile with the server
  // before replacing it. Starting yesterday's entry after midnight is stale too.
  const nextIn = useDailyCountdown(day, () => {
    if (authStatus !== "authed" || runView || loading || starting) return;
    setDay(dailyKey());
    setPersonalBestDay(null);
    void load();
  });
  const champion = status?.champion ?? null;
  const inRun = runView !== null;

  return (
    <div
      className={
        "setup setup--challenge challenge-lobby" + (inRun ? " challenge-lobby--playing" : "")
      }
    >
      <header className="setup__hero">
        <div className="challenge-lobby__nav">
          <Button variant="ghost" onClick={onBack}>
            {t("bar.home")}
          </Button>
          <span className="daily__day">{formatDay(status?.day ?? day)}</span>
        </div>
        <h1 className="setup__logo">{t("daily.title")}</h1>
        {!inRun && <p className="setup__tagline">{t("daily.tagline")}</p>}
      </header>
      {!inRun && stake.prize && (
        <ChallengeStakeBanner trophy={stake.prize} kind="daily" onOpen={stake.open} />
      )}
      <div className="daily__layout">
        <div className="setup__panel daily" aria-busy={loading || starting}>
          {authStatus === "loading" ? (
            <p className="daily__note" role="status">
              {t("daily.loading")}
            </p>
          ) : authStatus !== "authed" ? (
            <>
              <p className="daily__note">{t("daily.signInRequired")}</p>
              <ChallengeEntry
                label={t(onCreateAccount ? "growth.createForDaily" : "home.signIn")}
                onStart={onCreateAccount ?? onSignIn}
              />
              {onCreateAccount && (
                <Button variant="ghost" onClick={onSignIn}>
                  {t("growth.signInForDaily")}
                </Button>
              )}
              <div className="growth-practice-link">
                <p>{t("growth.practiceFree")}</p>
                <Button variant="ghost" onClick={onPractice}>
                  {t("growth.tryPractice")}
                </Button>
              </div>
            </>
          ) : (
            <>
              {error && coming && (
                <p className="daily__note" role="status">
                  {t("online.waking")}
                </p>
              )}
              {error && !coming && (
                <div className="challenge-lobby__error">
                  <p role="alert">{error}</p>
                  <Button onClick={() => void load()} disabled={loading}>
                    {t("challenge.retry")}
                  </Button>
                </div>
              )}
              {loading && (
                <p className="daily__note" role="status">
                  {t("daily.loading")}
                </p>
              )}
              {!loading && runView && (
                <ChallengeRun
                  initial={runView}
                  dice3d={dice3d}
                  playMove={playDailyMove}
                  resumeRun={resumeRun}
                  onFinished={onFinished}
                />
              )}
              {!loading && !runView && !error && status && (
                <>
                  {played && status.run ? (
                    <>
                      <div
                        className={
                          personalBestDay === status.day ? "challenge-score-record" : undefined
                        }
                      >
                        {personalBestDay === status.day && <ChallengePersonalBest announce />}
                        <DailyShareCard
                          day={status.day}
                          result={status.run}
                          rankText={
                            status.yourRank
                              ? t("daily.yourRank", {
                                  rank: status.yourRank,
                                  players: status.players,
                                })
                              : undefined
                          }
                        />
                      </div>
                      <RunRecap kind="daily" score={status.run.score} />
                      <ReminderOffer streak={status.streak} />
                      <p className="daily__note challenge-lobby__complete">{t("daily.played")}</p>
                      <Button variant="bank" onClick={onWeekly}>
                        {t("growth.nextWeekly")}
                      </Button>
                    </>
                  ) : (
                    <ChallengeEntry
                      label={starting ? t("challenge.starting") : t("daily.play")}
                      busy={starting}
                      onStart={() => void begin()}
                      intro={t("daily.intro", { turns: DAILY_TURNS })}
                    >
                      <p className="daily__note daily__note--locked">
                        <Icon name="lock" /> {t("daily.boardLocked")}
                      </p>
                    </ChallengeEntry>
                  )}
                  <ChallengeClocks items={[{ label: t("daily.nextIn"), ms: nextIn }]} />
                  {played && (
                    <ChallengeStandings
                      mode="daily"
                      entries={status.leaderboard}
                      friends={status.friendsLeaderboard}
                      onFriends={onFriends}
                      onRead={(entry, friendsRank) => setReading({ ...entry, friendsRank })}
                    />
                  )}
                </>
              )}
              {!inRun && !loading && status && (
                <div className="challenge-lobby__extras">
                  {status.streak > 0 && (
                    <p className="daily__streak">
                      <Icon name="check" /> {t("daily.streak", { n: status.streak })}
                    </p>
                  )}
                  {unlocked.length > 0 && (
                    <div className="unlocks">
                      <div className="unlocks__head">
                        {unlocked.length > 1
                          ? t("gameOver.unlockedMany")
                          : t("gameOver.unlockedOne")}
                      </div>
                      {unlocked.map((a) => (
                        <div className="unlocks__row" key={a.id}>
                          <span className="unlocks__icon">{a.icon}</span>
                          <span>
                            <strong>{t(`ach.${a.id}.title` as MsgKey)}</strong> —{" "}
                            {t(`ach.${a.id}.desc` as MsgKey)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  {champion && (
                    <div className="daily__herald">
                      <span className="daily__heraldFace" aria-hidden="true">
                        <ChallengeAvatar {...champion} />
                        <span className="daily__crown">👑</span>
                      </span>
                      <span className="daily__heraldBody">
                        <strong className="daily__heraldName">
                          {t("daily.wonTheDay", { name: champion.username })}
                        </strong>
                        <span className="daily__heraldSub">
                          {t("daily.wonWith", {
                            day: formatDay(champion.day),
                            score: n(champion.score),
                          })}
                        </span>
                      </span>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
        {authStatus === "authed" && !inRun && !loading && status && status.champions.length > 0 && (
          <aside className="setup__panel daily-hall">
            <details className="challenge-lobby__history">
              <summary>{t("daily.hall")}</summary>
              <ol className="daily-hall__list">
                {status.champions.map((c) => (
                  <li className={hallRowClass("daily", c.day)} key={c.day}>
                    <span className="daily-hall__face" aria-hidden="true">
                      <ChallengeAvatar {...c} />
                    </span>
                    <span className="daily-hall__body">
                      <span className="daily-hall__name">{c.username}</span>
                      <span className="daily-hall__when">{formatDay(c.day)}</span>
                      <HolidayHallTag kind="daily" period={c.day} />
                    </span>
                    <span className="daily-hall__score">{n(c.score)}</span>
                    {c.watch && (
                      <WatchWinner
                        name={c.username}
                        onWatch={() =>
                          setWatching({ kind: "daily", period: c.day, username: c.username })
                        }
                      />
                    )}
                  </li>
                ))}
              </ol>
            </details>
          </aside>
        )}
      </div>
      {onRollData && authStatus === "authed" && !inRun && <RollDataButton onOpen={onRollData} />}
      {watching && <RunReplay run={watching} onClose={() => setWatching(null)} />}
      {reading && !watching && (
        <ChallengeEntryDetails
          mode="daily"
          entry={reading}
          friendsRank={reading.friendsRank}
          players={status?.players ?? 0}
          onClose={() => setReading(null)}
          onWatch={() =>
            status && setWatching({ kind: "daily", period: status.day, username: reading.username })
          }
        />
      )}
      {stake.trophy && <HolidayGift gift={stake.trophy} stake="daily" onClose={stake.dismiss} />}
    </div>
  );
}

/** A key change, rather than a zero countdown, detects Chicago midnight/DST. */
function useDailyCountdown(day: string, onRollover: () => void): number {
  const [remaining, setRemaining] = useState(() => msUntilNextDaily());
  const rollover = useRef(onRollover);
  rollover.current = onRollover;
  useEffect(() => {
    const tick = () => {
      setRemaining(msUntilNextDaily());
      if (dailyKey() !== day) rollover.current();
    };
    tick();
    const id = window.setInterval(tick, 1000);
    // A suspended phone tab catches up as soon as it becomes visible.
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [day]);
  return remaining;
}
