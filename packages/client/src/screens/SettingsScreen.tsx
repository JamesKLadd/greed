import { useId, useState } from "react";
import { loadSettings, updateSettings, type Settings } from "../game/settings.js";
import { play } from "../game/sfx.js";
import { LOCALES, useI18n, type MsgKey } from "../i18n/i18n.js";
import { Button, Screen } from "../ui/index.js";
import { usageEnabled, setUsageEnabled } from "../game/growth.js";
import { testPush, usePush, type PushState } from "../net/push.js";
import { apiErrorText } from "../i18n/apiError.js";
import { useAuth } from "../game/auth.js";
import { isSeasonalPreference, SEASONAL_PREFERENCES } from "../game/seasonal.js";

// Keep this component outside the screen: changing a setting must not remount
// the switch and leave keyboard focus behind.
function SettingToggle({
  label,
  hint,
  value,
  disabled = false,
  onChange,
}: {
  label: string;
  hint: string;
  value: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) {
  const hintId = useId();
  return (
    <div className="settings-row settings-row--toggle">
      <div className="settings-row__text">
        <span className="settings-row__label">{label}</span>
        <span className="settings-row__hint" id={hintId}>
          {hint}
        </span>
      </div>
      <button
        className={`switch${value ? " switch--on" : ""}`}
        type="button"
        role="switch"
        aria-checked={value}
        aria-label={label}
        aria-describedby={hintId}
        disabled={disabled}
        onClick={() => onChange(!value)}
      >
        <span className="switch__knob" />
      </button>
    </div>
  );
}

/** Why the switch cannot be turned on from here, where it cannot. */
const PUSH_HINT: Partial<Record<PushState, MsgKey>> = {
  blocked: "push.blocked",
  install: "push.install",
  unsupported: "push.unsupported",
};

/** A real one, on demand: the only way to know a phone lets them through. */
function TestReminder() {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  return (
    <div className="settings-test">
      <Button
        loading={busy}
        onClick={() => {
          setBusy(true);
          setSaid("");
          testPush()
            .then(
              (sent) => setSaid(t(sent ? "push.testSent" : "push.testFailed")),
              (err: unknown) => setSaid(apiErrorText(t, err, "push.testFailed")),
            )
            .finally(() => setBusy(false));
        }}
      >
        {t("push.test")}
      </Button>
      <p className="settings-row__hint" role="status">
        {said}
      </p>
    </div>
  );
}

function ReminderSetting() {
  const { t } = useI18n();
  const { status } = useAuth();
  const { state, busy, error, turn } = usePush();
  const usable = status === "authed" && (state === "on" || state === "off");
  const hint = status !== "authed" ? "push.signIn" : ((state && PUSH_HINT[state]) ?? "push.hint");
  return (
    <>
      <SettingToggle
        label={t("push.label")}
        hint={t(hint)}
        value={usable && state === "on"}
        disabled={!usable || busy}
        onChange={turn}
      />
      {error !== null && <p role="alert">{apiErrorText(t, error, "push.failed")}</p>}
      {usable && state === "on" && <TestReminder />}
    </>
  );
}

export function SettingsScreen({ onBack }: { onBack: () => void }) {
  const { t, n, locale, setLocale } = useI18n();
  const ids = useId();
  const [settings, setSettings] = useState<Settings>(() => loadSettings());
  const [usage, setUsage] = useState(usageEnabled);
  const patch = (p: Partial<Settings>) => setSettings(updateSettings(p));
  const sfxPercent = Math.round(settings.sfxVolume * 100);
  const musicPercent = Math.round(settings.musicVolume * 100);

  return (
    <Screen
      hero={false}
      className="support-screen"
      panelClassName="support-panel support-settings"
      actions={
        <Button variant="ghost" onClick={onBack}>
          {t("bar.home")}
        </Button>
      }
    >
      <header className="support-panel__heading">
        <h1>{t("settings.title")}</h1>
        <p className="support-panel__intro">{t("settings.tagline")}</p>
      </header>

      <section className="support-section" aria-labelledby={`${ids}-seasonal`}>
        <h2 id={`${ids}-seasonal`}>{t("settings.seasonal.section")}</h2>
        <div className="settings-row settings-row--choice">
          <div className="settings-row__text">
            <label className="settings-row__label" htmlFor={`${ids}-seasonal-choice`}>
              {t("settings.seasonal.label")}
            </label>
            <span className="settings-row__hint" id={`${ids}-seasonal-hint`}>
              {t("settings.seasonal.hint")}
            </span>
          </div>
          <select
            id={`${ids}-seasonal-choice`}
            className="seasonal-select"
            value={settings.seasonalTheme}
            aria-describedby={`${ids}-seasonal-hint ${ids}-seasonal-dates`}
            onChange={(event) => {
              const value = event.target.value;
              if (isSeasonalPreference(value)) patch({ seasonalTheme: value });
            }}
          >
            {SEASONAL_PREFERENCES.map((preference) => (
              <option key={preference} value={preference}>
                {t(`settings.seasonal.${preference}`)}
              </option>
            ))}
          </select>
        </div>
        <p className="settings-row__hint" id={`${ids}-seasonal-dates`}>
          {t("settings.seasonal.dates")}
        </p>
      </section>

      <section className="support-section" aria-labelledby={`${ids}-interface`}>
        <h2 id={`${ids}-interface`}>{t("settings.section.interface")}</h2>
        <div className="settings-row settings-row--choice">
          <div className="settings-row__text">
            <span className="settings-row__label">{t("settings.language")}</span>
            <span className="settings-row__hint" id={`${ids}-language-hint`}>
              {t("settings.language.hint")}
            </span>
          </div>
          <div
            className="segmented"
            role="group"
            aria-label={t("settings.language")}
            aria-describedby={`${ids}-language-hint`}
          >
            {LOCALES.map((l) => (
              <button
                key={l.code}
                type="button"
                className={
                  locale === l.code ? "segmented__btn segmented__btn--on" : "segmented__btn"
                }
                aria-pressed={locale === l.code}
                onClick={() => setLocale(l.code)}
              >
                {l.label}
              </button>
            ))}
          </div>
        </div>
        <div className="settings-row settings-row--choice">
          <div className="settings-row__text">
            <span className="settings-row__label">{t("settings.textSize")}</span>
            <span className="settings-row__hint" id={`${ids}-text-hint`}>
              {t("settings.textSize.hint")}
            </span>
          </div>
          <div
            className="segmented"
            role="group"
            aria-label={t("settings.textSize")}
            aria-describedby={`${ids}-text-hint`}
          >
            {(["normal", "large"] as const).map((ts) => (
              <button
                key={ts}
                type="button"
                className={
                  settings.textScale === ts ? "segmented__btn segmented__btn--on" : "segmented__btn"
                }
                aria-pressed={settings.textScale === ts}
                onClick={() => patch({ textScale: ts })}
              >
                {ts === "normal" ? t("settings.textSize.normal") : t("settings.textSize.large")}
              </button>
            ))}
          </div>
        </div>
        <SettingToggle
          label={t("settings.contrast")}
          hint={t("settings.contrast.hint")}
          value={settings.highContrast}
          onChange={(v) => patch({ highContrast: v })}
        />
        <SettingToggle
          label={t("settings.colorblind")}
          hint={t("settings.colorblind.hint")}
          value={settings.colorblind}
          onChange={(v) => patch({ colorblind: v })}
        />
        <SettingToggle
          label={t("settings.motion")}
          hint={t("settings.motion.hint")}
          value={settings.reduceMotion}
          onChange={(v) => patch({ reduceMotion: v })}
        />
      </section>

      <section className="support-section" aria-labelledby={`${ids}-table`}>
        <h2 id={`${ids}-table`}>{t("settings.section.table")}</h2>
        <SettingToggle
          label={t("settings.guidance")}
          hint={t("settings.guidance.hint")}
          value={settings.showGuidance}
          onChange={(v) => patch({ showGuidance: v })}
        />
        <SettingToggle
          label={t("settings.dice3d")}
          hint={t("settings.dice3d.hint")}
          value={settings.dice3d}
          onChange={(v) => patch({ dice3d: v })}
        />
        <SettingToggle
          label={t("settings.turnScore")}
          hint={t("settings.turnScore.hint")}
          value={settings.showTurnScore}
          onChange={(v) => patch({ showTurnScore: v })}
        />
        <SettingToggle
          label={t("settings.hideCode")}
          hint={t("settings.hideCode.hint")}
          value={settings.hideRoomCode}
          onChange={(v) => patch({ hideRoomCode: v })}
        />
      </section>

      <section className="support-section" aria-labelledby={`${ids}-reminders`}>
        <h2 id={`${ids}-reminders`}>{t("push.section")}</h2>
        <ReminderSetting />
      </section>

      <section className="support-section" aria-labelledby={`${ids}-privacy`}>
        <h2 id={`${ids}-privacy`}>{t("growth.privacy")}</h2>
        <SettingToggle
          label={t("growth.usage")}
          hint={t("growth.usageHint")}
          value={usage}
          onChange={(v) => {
            setUsageEnabled(v);
            setUsage(usageEnabled());
          }}
        />
        <a href="/privacy/" target="_blank" rel="noreferrer">
          {t("growth.privacyDetails")}
        </a>
      </section>

      <section className="support-section" aria-labelledby={`${ids}-audio`}>
        <h2 id={`${ids}-audio`}>{t("settings.section.audio")}</h2>
        <div className="settings-row settings-row--volume">
          <div className="settings-row__text">
            <label className="settings-row__label" htmlFor={`${ids}-sfx`}>
              {t("settings.sfx")}
            </label>
            <span className="settings-row__hint" id={`${ids}-sfx-hint`}>
              {t("settings.sfx.hint")}
            </span>
          </div>
          <div className="settings-volume">
            <input
              id={`${ids}-sfx`}
              className="slider"
              type="range"
              min={0}
              max={100}
              value={sfxPercent}
              aria-describedby={`${ids}-sfx-hint`}
              aria-valuetext={t("settings.volume", { value: n(sfxPercent) })}
              onChange={(e) => patch({ sfxVolume: Number(e.target.value) / 100 })}
              onPointerUp={() => play("bank")}
              onKeyUp={(e) => {
                if (
                  [
                    "ArrowLeft",
                    "ArrowRight",
                    "ArrowUp",
                    "ArrowDown",
                    "Home",
                    "End",
                    "PageUp",
                    "PageDown",
                  ].includes(e.key)
                )
                  play("bank");
              }}
            />
            <output htmlFor={`${ids}-sfx`}>{t("settings.volume", { value: n(sfxPercent) })}</output>
          </div>
        </div>
        <div className="settings-row settings-row--volume">
          <div className="settings-row__text">
            <label className="settings-row__label" htmlFor={`${ids}-music`}>
              {t("settings.music")}
            </label>
            <span className="settings-row__hint" id={`${ids}-music-hint`}>
              {t("settings.music.hint")}
            </span>
          </div>
          <div className="settings-volume">
            <input
              id={`${ids}-music`}
              className="slider"
              type="range"
              min={0}
              max={100}
              value={musicPercent}
              aria-describedby={`${ids}-music-hint`}
              aria-valuetext={t("settings.volume", { value: n(musicPercent) })}
              onChange={(e) => patch({ musicVolume: Number(e.target.value) / 100 })}
            />
            <output htmlFor={`${ids}-music`}>
              {t("settings.volume", { value: n(musicPercent) })}
            </output>
          </div>
        </div>
      </section>
    </Screen>
  );
}
