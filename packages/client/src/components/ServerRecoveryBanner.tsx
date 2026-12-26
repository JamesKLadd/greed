import { useServerRecovery } from "../net/serverRecovery.js";
import { useT } from "../i18n/i18n.js";

/** Says the game server is waking or being restarted, and then that it is back. */
export function ServerRecoveryBanner() {
  const t = useT();
  const state = useServerRecovery();
  if (state === "idle") return null;
  return (
    <div className={`server-recovery server-recovery--${state}`} role="status">
      {state !== "back" && <span className="server-recovery__spinner" aria-hidden="true" />}
      <span>{t(`server.${state}`)}</span>
    </div>
  );
}
