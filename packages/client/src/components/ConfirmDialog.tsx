import { useRef } from "react";
import { Button, Modal } from "../ui/index.js";
import { useT } from "../i18n/i18n.js";

/**
 * "Are you sure?", for the taps that throw a game away.
 *
 * Opens on the way BACK, not on the action: the dialog is here because of a
 * stray tap, and Enter straight after one must not finish the job.
 */
export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const keep = useRef<HTMLButtonElement>(null);
  return (
    <Modal
      title={title}
      onClose={onCancel}
      initialFocusRef={keep}
      actions={
        <>
          <button ref={keep} type="button" className="btn btn--roll" onClick={onCancel}>
            {t("confirm.keepPlaying")}
          </button>
          <Button variant="ghost" onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p className="confirm-dialog__body">{body}</p>
    </Modal>
  );
}
