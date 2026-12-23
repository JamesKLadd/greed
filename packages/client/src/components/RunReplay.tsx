import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchReplay, type RunReplay as Replay, type WatchedRun } from "../net/runs.js";
import { ApiError } from "../net/auth.js";
import { useBetaActive } from "../beta/BetaContext.js";
import { useAppearance } from "../beta/AppearanceContext.js";
import { appearanceVars } from "../beta/appearance.js";
import { onlineAppearance } from "../beta/onlineScene.js";
import { diceVarsById } from "../game/cosmetics.js";
import {
  framePoints,
  holdMs,
  REPLAY_SPEEDS,
  tumbleMs,
  turnStarts,
  type ReplaySpeed,
} from "../game/replayPace.js";
import { loadSettings } from "../game/settings.js";
import { play } from "../game/sfx.js";
import { apiErrorText } from "../i18n/apiError.js";
import { useI18n } from "../i18n/i18n.js";
import { Button, Icon, Modal } from "../ui/index.js";
import { Die } from "./Die.js";
import "../styles/run-replay.css";

/** Somebody's finished run, played back: their dice, on the watcher's table. */
export function RunReplay({
  run,
  onClose,
  onPlay,
}: {
  run: WatchedRun;
  onClose: () => void;
  /** Offered to someone sent a link: their way into the challenge it came from. */
  onPlay?: () => void;
}) {
  const { t } = useI18n();
  const [replay, setReplay] = useState<Replay | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [slow, setSlow] = useState(false);
  const name = replay?.username ?? ("username" in run ? run.username : null);

  const load = useCallback(() => {
    let live = true;
    setError(null);
    setSlow(false);
    // A shared link is often what wakes a sleeping server.
    const id = window.setTimeout(() => setSlow(true), 4000);
    fetchReplay(run).then(
      (r) => live && setReplay(r),
      (err: unknown) => live && setError(err),
    );
    return () => {
      live = false;
      window.clearTimeout(id);
    };
  }, [run]);
  useEffect(() => load(), [load]);

  return (
    <Modal
      title={name ? t("replay.title", { name }) : t("replay.titleShared")}
      onClose={onClose}
      scroll
      className="replay-card"
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.close")}
          </Button>
          {onPlay && (
            <Button variant="roll" onClick={onPlay}>
              {t("replay.playWeekly")}
            </Button>
          )}
        </>
      }
    >
      {error !== null ? (
        <div className="replay__wait">
          <p role="alert">{apiErrorText(t, error, "replay.failed")}</p>
          {/* Asking again cannot bring back a run the server has said is gone. */}
          {!(error instanceof ApiError && error.code?.startsWith("replay.")) && (
            <Button onClick={() => load()}>{t("common.tryAgain")}</Button>
          )}
        </div>
      ) : replay ? (
        <ReplayPlayer replay={replay} />
      ) : (
        <p className="replay__wait" role="status">
          {t(slow ? "online.waking" : "replay.loading")}
        </p>
      )}
    </Modal>
  );
}

function reducedMotion(): boolean {
  return (
    loadSettings().reduceMotion ||
    (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches)
  );
}

export function ReplayPlayer({ replay }: { replay: Replay }) {
  const { t, n } = useI18n();
  const beta = useBetaActive();
  const { appearance } = useAppearance();
  const { frames } = replay;
  const [still] = useState(reducedMotion);
  const [dice3d] = useState(() => loadSettings().dice3d);
  const [speed, setSpeed] = useState<ReplaySpeed>(1);
  const [playing, setPlaying] = useState(true);
  /** The move on show, and whether its dice are still in the air. */
  const [{ at, rolling }, setStep] = useState({ at: 0, rolling: !still });
  /** The furthest move watched. Turns past it keep their outcome to themselves. */
  const seen = useRef(-1);
  if (!rolling) seen.current = Math.max(seen.current, at);
  const starts = useMemo(() => turnStarts(frames), [frames]);
  const last = frames.length - 1;

  const goTo = useCallback(
    (index: number, moving: boolean) => {
      const tumbles = moving && !still && tumbleMs(speed) > 0 && frames[index].move === "ROLL";
      setStep({ at: index, rolling: tumbles });
    },
    [frames, speed, still],
  );

  useEffect(() => {
    // Dice already thrown always land, even when paused in mid-air.
    if (rolling) {
      const id = window.setTimeout(() => setStep({ at, rolling: false }), tumbleMs(speed));
      return () => window.clearTimeout(id);
    }
    if (!playing) return;
    const id = window.setTimeout(
      () => {
        if (at < last) goTo(at + 1, true);
        else setPlaying(false);
      },
      holdMs(frames[at], speed),
    );
    return () => window.clearTimeout(id);
  }, [at, rolling, playing, speed, frames, last, goTo]);

  // Sounds follow the show, so they stop with it: jumping about while paused is silent.
  const heard = useRef("");
  useEffect(() => {
    const now = `${at}:${rolling}`;
    if (!playing || heard.current === now) return;
    heard.current = now;
    const f = frames[at];
    if (rolling) play("tumble");
    else if (f.outcome === "busted") play(f.atRisk > 0 ? "bust" : "awww");
    else if (f.outcome === "banked") play("bank");
    else if (f.hot) play("hotDice");
  }, [at, rolling, playing, frames]);

  const frame = frames[at];
  // While the dice are in the air the table still shows what it did before.
  const before = at > 0 && frames[at - 1].turn === frame.turn ? frames[at - 1] : null;
  const total = rolling ? (at > 0 ? frames[at - 1].total : 0) : frame.total;
  const atRisk = rolling ? (before?.atRisk ?? 0) : frame.outcome ? 0 : frame.atRisk;
  const points = n(framePoints(frames, at));
  const status = rolling
    ? t("run.rolling")
    : frame.outcome === "busted"
      ? frame.atRisk > 0
        ? t("replay.bustLost", { points })
        : t("replay.bust")
      : frame.outcome === "banked"
        ? t("replay.banked", { points })
        : frame.hot
          ? t("replay.hot")
          : frame.move === "ROLL"
            ? t("replay.rolled", { points })
            : t("replay.holding");
  const done = at === last && !playing && !rolling;
  const skin = beta
    ? {
        ...diceVarsById(replay.dice),
        ...appearanceVars(onlineAppearance(appearance, "them", { them: replay.dice })),
      }
    : diceVarsById(replay.dice);

  return (
    <div className="replay">
      <div
        className="daily__run replay__table"
        data-seasonal-table={!beta || appearance.table === "club" ? "default" : undefined}
        style={skin}
      >
        <div className="daily__meters">
          <div className="meter daily__meter-turn">
            <span className="meter__label">{t("run.turn")}</span>
            <span className="meter__value">
              {frame.turn}/{starts.length}
            </span>
          </div>
          <div className="meter daily__meter-banked">
            <span className="meter__label">{t("run.bankedTotal")}</span>
            <span className="meter__value">{n(total)}</span>
          </div>
          <div className="meter daily__meter-risk">
            <span className="meter__label">{t("run.atRisk")}</span>
            <span className="meter__value">{n(atRisk)}</span>
          </div>
        </div>
        <div className="daily__callSlot">
          {frame.hand && frame.move === "ROLL" && !rolling && !frame.outcome && (
            <div
              key={at}
              className={`felt__call felt__call--${frame.hand === "straight" ? "straight" : "five"}`}
            >
              {t(frame.hand === "straight" ? "call.straight" : "call.five")}
            </div>
          )}
        </div>
        <div
          className={[
            "dice-tray",
            "daily__dice",
            frame.outcome === "busted" && !rolling ? "dice-tray--busted" : "",
            frame.hot && !rolling ? "dice-tray--hot" : "",
          ]
            .filter(Boolean)
            .join(" ")}
        >
          {frame.dice.map((value, i) => {
            const thrown = rolling && frame.thrown.includes(i);
            return (
              <span className="daily__dieCell" key={i}>
                <Die
                  value={thrown && at > 0 ? frames[at - 1].dice[i] : value}
                  size={46}
                  locked={rolling ? !thrown : frame.held[i]}
                  rolling={thrown}
                  landing={thrown ? value : undefined}
                  dimensional={dice3d}
                />
              </span>
            );
          })}
        </div>
        {/* Read out only when stepping through by hand: a running commentary
            would talk over itself. */}
        <p className="daily__status" role="status" aria-live={playing ? "off" : "polite"}>
          {done ? t("replay.done", { score: n(replay.score) }) : status}
        </p>
      </div>

      <div className="replay__controls">
        <Button
          onClick={() => {
            if (at === last && !rolling) goTo(0, true);
            setPlaying(done || !playing);
          }}
        >
          <Icon name={done ? "refresh" : playing ? "pause" : "play"} />{" "}
          {t(done ? "replay.again" : playing ? "replay.pause" : "replay.play")}
        </Button>
        <div className="segmented" role="group" aria-label={t("replay.speed")}>
          {REPLAY_SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              className={speed === s ? "segmented__btn segmented__btn--on" : "segmented__btn"}
              aria-pressed={speed === s}
              onClick={() => setSpeed(s)}
            >
              {s}×
            </button>
          ))}
        </div>
      </div>
      <div className="replay__turns" role="group" aria-label={t("replay.jump")}>
        {starts.map((start, i) => {
          const end = (starts[i + 1] ?? frames.length) - 1;
          const bust = frames[end].outcome === "busted";
          const known = end <= seen.current;
          return (
            <button
              key={start}
              type="button"
              className="replay__turn"
              aria-current={frame.turn === i + 1 ? "true" : undefined}
              aria-label={
                !known
                  ? t("replay.turn", { turn: i + 1 })
                  : bust
                    ? t("recap.turnBust", { turn: i + 1 })
                    : t("recap.turnBanked", { turn: i + 1, points: n(framePoints(frames, end)) })
              }
              onClick={() => goTo(start, playing)}
            >
              {i + 1}
              <small aria-hidden="true">
                {!known ? "·" : bust ? "✕" : n(framePoints(frames, end))}
              </small>
            </button>
          );
        })}
      </div>
    </div>
  );
}
