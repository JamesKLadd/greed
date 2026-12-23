import { useEffect, useId, useState } from "react";
import { throwEvents, type RecapThrow, type RunRecap as Recap } from "@greed/bots";
import type { DieValue } from "@greed/core";
import { fetchRecap, type ChallengeKind } from "../net/runs.js";
import { ChallengeSummaryStats } from "./ChallengeLobby.js";
import { Die } from "./Die.js";
import { useI18n, type MsgKey } from "../i18n/i18n.js";
import "../styles/run-recap.css";

/**
 * How the run just played went: the dice and the choices judged apart, the
 * throws that stood out, and the shape of its ten turns.
 *
 * An extra on the results, so while it loads, or if it cannot, it is simply not
 * there: the score above it is the thing that has to be right.
 */
export function RunRecap({
  kind,
  score,
  stats = false,
}: {
  kind: ChallengeKind;
  /** The score this must be the recap of; anything else is a different run. */
  score: number;
  /** Include the best turn, busts and hot dice, where nothing else shows them. */
  stats?: boolean;
}) {
  const [recap, setRecap] = useState<Recap | null>(null);
  useEffect(() => {
    let live = true;
    setRecap(null);
    fetchRecap(kind).then(
      (r) => live && setRecap(r?.score === score ? r : null),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [kind, score]);
  return recap && <RunRecapView recap={recap} stats={stats} />;
}

export function RunRecapView({ recap, stats }: { recap: Recap; stats: boolean }) {
  const { t } = useI18n();
  return (
    <section className="recap" aria-label={t("recap.title")}>
      <h3 className="recap__title">{t("recap.title")}</h3>
      <p className="recap__verdict">{t(`recap.verdict.${recap.luck}.${recap.play}` as MsgKey)}</p>
      <TurnStrip recap={recap} />
      <div className="recap__throws">
        {recap.luckiest && <Moment throwOf={recap.luckiest} label="recap.luckiest" kind />}
        {recap.unluckiest && <Moment throwOf={recap.unluckiest} label="recap.unluckiest" />}
      </div>
      {stats && <ChallengeSummaryStats result={recap} />}
    </section>
  );
}

function Moment({
  throwOf: r,
  label,
  kind = false,
}: {
  throwOf: RecapThrow;
  label: MsgKey;
  kind?: boolean;
}) {
  const { t, n, locale } = useI18n();
  const faces = [...r.faces].map(Number) as DieValue[];
  const held = [...r.held].map(Number) as DieValue[];
  const what = r.bust
    ? r.atRisk > 0
      ? t("recap.bustLost", { turn: r.turn, points: n(r.atRisk) })
      : t(faces.length === 5 ? "recap.superBust" : "recap.bust", { turn: r.turn })
    : throwEvents(r).straight
      ? t("recap.straight", { turn: r.turn })
      : throwEvents(r).five
        ? t("recap.five", { turn: r.turn })
        : t("recap.paid", { turn: r.turn, points: n(r.gain) });
  // Below one in a hundred a percentage stops meaning much; "1 in 324" does.
  const odds =
    r.chance < 0.01
      ? t("recap.oneIn", { n: n(Math.round(1 / r.chance)) })
      : new Intl.NumberFormat(locale, { style: "percent" }).format(r.chance);
  return (
    <div className="recap__throw">
      <span className="recap__label">{t(label)}</span>
      <span className="recap__dice" role="img" aria-label={[...held, ...faces].join(", ")}>
        {held.map((v, i) => (
          <span className="recap__held" key={`h${i}`}>
            <Die value={v} size={22} inline />
          </span>
        ))}
        {faces.map((v, i) => (
          <Die value={v} size={26} inline key={i} />
        ))}
      </span>
      <strong>{what}</strong>
      <span className="recap__odds">{t(kind ? "recap.oddsGood" : "recap.oddsBad", { odds })}</span>
    </div>
  );
}

/** The height shared by the bars, and the room under them for a bust's cross. */
const PLOT_REM = 7.5;
const CROSS_REM = 1.25;

/**
 * Ten turns, side by side: what each banked rises from the line, what each bust
 * lost hangs below it. A bust also carries a cross, so the two are never told
 * apart by colour alone, and one that lost nothing still shows.
 */
function TurnStrip({ recap }: { recap: Recap }) {
  const { t, n } = useI18n();
  const [picked, setPicked] = useState<number | null>(null);
  const caption = useId();
  // One scale for both directions, sharing a fixed height between them, so a
  // loss is as tall as a bank of the same size.
  const most = (outcome: string) =>
    Math.max(0, ...recap.turns.map((x) => (x.outcome === outcome ? x.points : 0)));
  const scale = PLOT_REM / Math.max(1, most("banked") + most("busted"));
  const bar = (points: number) => ({ height: `${points * scale}rem` });
  const best = recap.turns.findIndex((x) => x.outcome === "banked" && x.points === recap.bestTurn);
  const read = (i: number) => {
    const turn = recap.turns[i];
    return turn.outcome === "banked"
      ? t("recap.turnBanked", { turn: i + 1, points: n(turn.points) })
      : turn.points > 0
        ? t("recap.turnLost", { turn: i + 1, points: n(turn.points) })
        : t("recap.turnBust", { turn: i + 1 });
  };
  const shown = picked ?? (best >= 0 ? best : null);
  return (
    <div className="recap__turns">
      <div
        className="recap__strip"
        role="group"
        aria-label={t("recap.turns")}
        style={{
          gridTemplateRows: `${most("banked") * scale}rem ${most("busted") * scale + CROSS_REM}rem auto`,
        }}
        onPointerLeave={() => setPicked(null)}
      >
        {recap.turns.map((turn, i) => (
          <button
            type="button"
            key={i}
            className={`recap__turn${shown === i ? " recap__turn--on" : ""}`}
            aria-label={read(i)}
            aria-describedby={caption}
            onPointerEnter={() => setPicked(i)}
            onFocus={() => setPicked(i)}
            onClick={() => setPicked(i)}
          >
            <span className="recap__up">
              {turn.outcome === "banked" && <i style={bar(turn.points)} />}
            </span>
            <span className="recap__down">
              {turn.outcome === "busted" && (
                <>
                  {turn.points > 0 && <i style={bar(turn.points)} />}
                  <b aria-hidden="true">✕</b>
                </>
              )}
            </span>
            <span className="recap__no" aria-hidden="true">
              {i + 1}
            </span>
          </button>
        ))}
      </div>
      <p className="recap__caption" id={caption}>
        {shown !== null && read(shown)}
      </p>
    </div>
  );
}
