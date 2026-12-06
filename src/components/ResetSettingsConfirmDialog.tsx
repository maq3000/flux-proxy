import React, { useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, RotateCcw, X } from "lucide-react";

export interface ResetSettingsConfirmDialogProps {
  open: boolean;
  userPresetsCount: number;
  autoResponderRulesCount: number;
  onCancel: () => void;
  onConfirm: () => Promise<void> | void;
}

export const ResetSettingsConfirmDialog: React.FC<
  ResetSettingsConfirmDialogProps
> = ({
  open,
  userPresetsCount,
  autoResponderRulesCount,
  onCancel,
  onConfirm,
}) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const titleId = useId();
  const [isResetting, setIsResetting] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open) {
        if (typeof dialog.showModal === "function") {
          dialog.showModal();
        } else {
          dialog.setAttribute("open", "");
        }
      }
      cancelButtonRef.current?.focus();
    } else if (dialog.open || dialog.hasAttribute("open")) {
      if (typeof dialog.close === "function") {
        dialog.close();
      } else {
        dialog.removeAttribute("open");
      }
    }
  }, [open]);

  // Pointer-bounds light-dismiss fallback when `<dialog closedby="any">` is not supported
  useEffect(() => {
    const dialog = dialogRef.current;
    if (
      !dialog ||
      (typeof HTMLDialogElement !== "undefined" &&
        "closedBy" in HTMLDialogElement.prototype)
    ) {
      return;
    }

    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };

    let pressedOutside = false;
    const onDown = (e: PointerEvent) => {
      pressedOutside = !isResetting && isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (!isResetting && pressedOutside && isOutside(e) && dialog.open) {
        if (typeof dialog.close === "function") {
          dialog.close();
        } else {
          dialog.removeAttribute("open");
          onCancel();
        }
      }
    };

    dialog.addEventListener("pointerdown", onDown);
    dialog.addEventListener("pointerup", onUp);
    return () => {
      dialog.removeEventListener("pointerdown", onDown);
      dialog.removeEventListener("pointerup", onUp);
    };
  }, [isResetting, onCancel]);

  const handleConfirm = async () => {
    if (isResetting) return;
    setIsResetting(true);
    try {
      await onConfirm();
    } finally {
      setIsResetting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(e) => {
        if (isResetting) e.preventDefault();
      }}
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = "";
        }
        if (!isResetting && openRef.current) {
          onCancel();
        }
      }}
      {...({ closedby: isResetting ? "none" : "any" } as Record<string, string>)}
      className="m-auto w-full max-w-md rounded-xl border border-strong bg-surface p-0 text-fg shadow-popover backdrop:bg-black/60 open:flex open:flex-col"
    >
      <div className="flex items-center justify-between border-b border-hairline px-4 py-3">
        <div className="flex items-center gap-2.5">
          <AlertTriangle
            className="h-4 w-4 shrink-0 text-status5xx-fg"
            aria-hidden="true"
          />
          <h1 id={titleId} className="text-sm font-semibold text-fg">
            Подтверждение сброса настроек
          </h1>
        </div>
        <button
          type="button"
          disabled={isResetting}
          onClick={onCancel}
          className="rounded p-1 text-muted hover:bg-hover hover:text-fg disabled:opacity-45"
          aria-label="Закрыть диалог сброса настроек"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="space-y-2 p-4 text-xs text-muted">
        <p className="text-fg">
          Вы действительно хотите сбросить все настройки FluxProxy к значениям
          по умолчанию?
        </p>
        <p>
          Пользовательские пресеты фильтров ({userPresetsCount}), настроенные
          ширины колонок, конфигурация групп тулбара, правила TLS/заголовков,
          AutoResponder ({autoResponderRulesCount}), HOSTS Remapping, Bandwidth
          Throttling и Upstream Proxy будут перезаписаны заводским профилем.
        </p>
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-hairline bg-canvas px-4 py-2.5">
        <button
          ref={cancelButtonRef}
          type="button"
          disabled={isResetting}
          onClick={onCancel}
          className="inline-flex h-8 items-center rounded-md border border-strong bg-surface px-3 text-xs font-semibold text-fg hover:bg-hover disabled:opacity-45"
        >
          Отмена
        </button>
        <button
          type="button"
          disabled={isResetting}
          onClick={() => void handleConfirm()}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-rose-600 px-3 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{isResetting ? "Сброс..." : "Сбросить к дефолтам"}</span>
        </button>
      </div>
    </dialog>
  );
};
