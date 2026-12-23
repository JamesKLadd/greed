import { useRef, useState, type ReactNode } from "react";
import { Button } from "../ui/index.js";
import { useT } from "../i18n/i18n.js";
import { recordGrowthEvent, type GrowthEvent } from "../game/growth.js";

export function ShareAction({
  title,
  text,
  url,
  label,
  event,
  createFile,
  children,
}: {
  title: string;
  text: string;
  /** The link, or how to get one that is only made once somebody shares. */
  url: string | (() => Promise<string>);
  label: string;
  event?: GrowthEvent;
  createFile?: () => Promise<File>;
  /** Buttons to go before these in the same row. */
  children?: ReactNode;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [manual, setManual] = useState(false);
  const locked = useRef(false);
  // Kept once made: a browser that refused to share because fetching the link
  // took too long is happy with the second press.
  const [link, setLink] = useState(typeof url === "string" ? url : null);
  const address = typeof url === "string" ? url : link;

  const send = async (copy: boolean) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setFeedback("");
    setManual(false);
    let made = address;
    try {
      made ??= typeof url === "string" ? url : await url();
      setLink(made);
      const fullText = `${text}\n${made}`;
      if (!copy && typeof navigator.share === "function") {
        let file: File | null = null;
        if (
          createFile &&
          navigator.canShare?.({ files: [new File([], "greed.png", { type: "image/png" })] })
        ) {
          try {
            file = await createFile();
          } catch {
            /* The message can still be shared. */
          }
        }
        await navigator.share(
          file ? { title, text: fullText, files: [file] } : { title, text, url: made },
        );
        setFeedback(t("growth.shared"));
      } else {
        await navigator.clipboard.writeText(fullText);
        setFeedback(t("growth.copied"));
      }
      if (event) recordGrowthEvent(event);
    } catch (err) {
      if (made === null) setFeedback(t("growth.linkFailed"));
      else if (!(err instanceof Error && err.name === "AbortError")) setManual(true);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  const download = async () => {
    if (!createFile || locked.current) return;
    locked.current = true;
    setBusy(true);
    setFeedback("");
    try {
      const file = await createFile();
      const blobUrl = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = file.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      setFeedback(t("growth.imageSaved"));
    } catch {
      setFeedback(t("growth.imageFailed"));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="growth-share">
      <div className="growth-share__actions">
        {children}
        <Button variant="roll" disabled={busy} onClick={() => void send(false)}>
          {label}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => void send(true)}>
          {t("growth.copy")}
        </Button>
        {createFile && (
          <Button variant="ghost" disabled={busy} onClick={() => void download()}>
            {t("growth.saveImage")}
          </Button>
        )}
      </div>
      <p className="growth-share__feedback" role="status">
        {feedback}
      </p>
      {manual && (
        <label className="growth-share__manual">
          {t("growth.copyManually")}
          <textarea
            readOnly
            value={`${text}\n${address}`}
            onFocus={(e) => e.currentTarget.select()}
          />
        </label>
      )}
    </div>
  );
}
