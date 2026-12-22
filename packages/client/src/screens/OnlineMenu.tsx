import { useEffect, useState } from "react";
import type { OnlineController } from "../net/useOnlineGame.js";
import { useAuth } from "../game/auth.js";
import { useT } from "../i18n/i18n.js";
import { Button, Screen } from "../ui/index.js";

interface OnlineMenuProps {
  net: OnlineController;
  onBack: () => void;
}

const NAME_KEY = "greed-name";
const CREATE_CD_KEY = "greed-create-cd";
const CREATE_COOLDOWN_MS = 8000;

/**
 * Remembered display name and room-creation cooldown.
 *
 * Guarded because a browser with site data blocked throws on every access, and
 * the name read below runs in a useState initialiser — so the whole Online
 * screen threw during its first render and landed in the crash boundary. The
 * cooldown is a courtesy anyway: the server keeps the same rule (see
 * CREATE_COOLDOWN_MS in server.ts), so losing it here changes nothing.
 */
function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore storage failures */
  }
}

/** Whole seconds left before another private room may be created (0 when ready). */
function createCooldownLeft(): number {
  const last = Number(readStored(CREATE_CD_KEY) ?? 0);
  if (!Number.isFinite(last)) return 0;
  return Math.max(0, Math.ceil((last + CREATE_COOLDOWN_MS - Date.now()) / 1000));
}

export function OnlineMenu({ net, onBack }: OnlineMenuProps) {
  const t = useT();
  const { user } = useAuth();
  const [name, setName] = useState(() => readStored(NAME_KEY) ?? "");
  const [code, setCode] = useState("");
  const [cooldown, setCooldown] = useState(() => createCooldownLeft());
  // Signed-in players always play under their account username.
  const locked = Boolean(user);

  // Tick the create-room cooldown down to zero.
  useEffect(() => {
    const id = window.setInterval(() => setCooldown(createCooldownLeft()), 250);
    return () => window.clearInterval(id);
  }, []);

  const rememberName = () => {
    if (!locked) writeStored(NAME_KEY, name.trim());
  };
  // When signed in, the server uses the account username regardless of this value,
  // but we send it for a correct pre-connect display.
  const displayName = locked ? user!.username : name.trim() || t("common.playerDefault");

  const createRoom = () => {
    if (createCooldownLeft() > 0) return; // rate-limit spam-creating rooms
    writeStored(CREATE_CD_KEY, String(Date.now()));
    setCooldown(createCooldownLeft());
    rememberName();
    net.createRoom(displayName);
  };

  const join = () => {
    rememberName();
    net.joinRoom(code, displayName);
  };

  return (
    <Screen tagline={t("onlineMenu.tagline")}>
      {net.error && (
        <div className="banner banner--sd online-error" onClick={net.dismissError}>
          {net.error} <span className="online-error__x">✕</span>
        </div>
      )}

      <label className="field">
        <span className="field__label">{t("onlineMenu.yourName")}</span>
        <input
          className="seats-config__name"
          value={locked ? user!.username : name}
          maxLength={16}
          placeholder={t("common.playerDefault")}
          readOnly={locked}
          onChange={(e) => setName(e.target.value)}
          onBlur={rememberName}
        />
        {locked && <span className="field__hint">{t("onlineMenu.lockedName")}</span>}
      </label>

      <div className="online-actions">
        <Button
          variant="roll"
          size="lg"
          onClick={() => {
            rememberName();
            net.quickMatch(displayName);
          }}
        >
          {t("onlineMenu.quickMatch")}
        </Button>
        <Button variant="bank" size="lg" disabled={cooldown > 0} onClick={createRoom}>
          {cooldown > 0 ? t("onlineMenu.createWait", { s: cooldown }) : t("onlineMenu.createRoom")}
        </Button>
      </div>

      <div className="join-row">
        <input
          className="seats-config__name join-row__code"
          value={code}
          placeholder={t("onlineMenu.roomCodePlaceholder")}
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          // Codes are pasted out of messages, spaces and all.
          onChange={(e) => setCode(e.target.value.replace(/\s/g, "").toUpperCase().slice(0, 4))}
          onKeyDown={(e) => {
            if (e.key === "Enter" && code.length === 4) join();
          }}
        />
        <Button disabled={code.length < 4} onClick={join}>
          {t("onlineMenu.join")}
        </Button>
        <Button
          variant="ghost"
          disabled={code.length < 4}
          title={t("onlineMenu.watchHint")}
          onClick={() => net.spectate(code)}
        >
          {t("onlineMenu.watch")}
        </Button>
      </div>

      <div className="setup__actions">
        <Button variant="ghost" onClick={onBack}>
          {t("bar.home")}
        </Button>
      </div>
    </Screen>
  );
}
