import { useState } from "react";
import { usePush } from "../net/push.js";
import { apiErrorText } from "../i18n/apiError.js";
import { useI18n } from "../i18n/i18n.js";
import { Button, Icon } from "../ui/index.js";

/** Long enough to be worth keeping, and to have shown they mean to come back. */
export const OFFER_AT_STREAK = 3;
const KEY = "greed:reminders-offered";

function answered(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return true; // nothing to remember a "no" with, so never ask
  }
}

/**
 * Offers streak reminders under a finished Daily, once per device. Either
 * answer puts it away for good; Settings has the switch from then on.
 */
export function ReminderOffer({ streak }: { streak: number }) {
  const { t } = useI18n();
  const { state, busy, error, turn } = usePush();
  const [closed, setClosed] = useState(answered);
  const [asked, setAsked] = useState(false);
  const settle = () => {
    try {
      localStorage.setItem(KEY, "1");
    } catch {
      /* asked again next time at worst */
    }
  };
  if (asked && state === "on")
    return (
      <p className="reminder-offer__done" role="status">
        <Icon name="check" /> {t("push.offerOn")}
      </p>
    );
  if (closed || streak < OFFER_AT_STREAK || state !== "off") return null;
  return (
    <section className="reminder-offer" aria-label={t("push.offerTitle")}>
      <h3>
        <Icon name="bell" /> {t("push.offerTitle")}
      </h3>
      <p>{t("push.offerBody", { n: streak })}</p>
      {error !== null && <p role="alert">{apiErrorText(t, error, "push.failed")}</p>}
      <div className="reminder-offer__actions">
        <Button
          variant="ghost"
          onClick={() => {
            settle();
            setClosed(true);
          }}
        >
          {t("push.offerNo")}
        </Button>
        <Button
          loading={busy}
          onClick={() => {
            settle();
            setAsked(true);
            turn(true);
          }}
        >
          {t("push.offerYes")}
        </Button>
      </div>
    </section>
  );
}
