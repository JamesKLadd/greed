import { useServerRecovery } from "../net/serverRecovery.js";
import { useT } from "../i18n/i18n.js";

/** Says the game server is being restarted, and then that it is back. */
export function ServerRecoveryBanner() {
  const t = useT();
  const state = useServerRecovery();
  if (state === "idle") return null;
  return (
    <div className={`server-recovery server-recovery--${state}`} role="status">
      {state === "restarting" && <span className="server-recovery__spinner" aria-hidden="true" />}
      <span>{t(state === "restarting" ? "server.restarting" : "server.back")}</span>
    </div>
  );
}
