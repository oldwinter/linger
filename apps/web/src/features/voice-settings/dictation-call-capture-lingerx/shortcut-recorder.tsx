import { Fragment, useEffect, useRef, useState } from "react";

import type { DesktopPlatform } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";

import {
  dictationCallCaptureMessages as m,
  useDictationT,
} from "./dictation-call-capture-copy";
import {
  captureDictationShortcutEvent,
  classifyShortcutSaveError,
  formatDictationShortcutDisplay,
  type DictationShortcutErrorCode,
} from "./shortcut-format";

export interface ShortcutRecorderProps {
  readonly defaultShortcut: string;
  readonly disabled?: boolean;
  readonly onResetShortcut: () => Promise<void>;
  readonly onSaveShortcut: (accelerator: string) => Promise<void>;
  readonly platform: DesktopPlatform;
  readonly shortcut: string;
}

type ShortcutErrorState = DictationShortcutErrorCode | "SAVE_FAILED" | null;

export function ShortcutRecorder({
  defaultShortcut,
  disabled = false,
  onResetShortcut,
  onSaveShortcut,
  platform,
  shortcut,
}: ShortcutRecorderProps) {
  const t = useDictationT();
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorState, setErrorState] = useState<ShortcutErrorState>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!recording || disabled) return;
    function onKeyDown(event: KeyboardEvent) {
      const captured = captureDictationShortcutEvent(event, platform);
      if (captured.kind === "ignored") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      if (captured.kind === "cancel") {
        setErrorState(null);
        setRecording(false);
        return;
      }
      if (captured.kind === "error") {
        setErrorState(captured.code);
        return;
      }
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      setBusy(true);
      setErrorState(null);
      setRecording(false);
      void onSaveShortcut(captured.accelerator)
        .catch((cause: unknown) => {
          if (mountedRef.current) {
            setErrorState(classifyShortcutSaveError(cause));
          }
        })
        .finally(() => {
          inFlightRef.current = false;
          if (mountedRef.current) setBusy(false);
        });
    }

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [disabled, onSaveShortcut, platform, recording]);

  const display = formatDictationShortcutDisplay(shortcut, platform);
  const isCustom =
    shortcut.trim().toLowerCase() !== defaultShortcut.trim().toLowerCase();
  const controlsDisabled = disabled || busy;

  const errorText =
    errorState === "RESERVED_SHORTCUT"
      ? t(m.dictationShortcutErrorReserved)
      : errorState === "INVALID_FORMAT"
        ? t(m.dictationShortcutErrorInvalid)
        : errorState === "SAVE_FAILED"
          ? t(m.dictationShortcutErrorSaveFailed)
          : null;

  function handleToggleRecording() {
    if (controlsDisabled || inFlightRef.current) return;
    setErrorState(null);
    setRecording((prev) => !prev);
  }

  function handleReset() {
    if (controlsDisabled || inFlightRef.current) return;
    inFlightRef.current = true;
    setRecording(false);
    setErrorState(null);
    setBusy(true);
    void onResetShortcut()
      .catch((cause: unknown) => {
        if (mountedRef.current) {
          setErrorState(classifyShortcutSaveError(cause));
        }
      })
      .finally(() => {
        inFlightRef.current = false;
        setBusy(false);
      });
  }

  const keyedTokens = (() => {
    const seen = new Map<string, number>();
    return display.tokens.map((token, position) => {
      const count = seen.get(token) ?? 0;
      seen.set(token, count + 1);
      return {
        id: count === 0 ? token : `${token}-${count}`,
        token,
        showPlus: platform !== "darwin" && position > 0,
      };
    });
  })();

  return (
    <div className="flex min-w-0 max-w-full flex-col items-end gap-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span
          aria-label={display.text}
          className="inline-flex flex-wrap items-center gap-1"
          data-testid="global-dictation-shortcut-display"
        >
          {keyedTokens.map((entry) => (
            <Fragment key={entry.id}>
              {entry.showPlus ? (
                <span
                  aria-hidden="true"
                  className="text-xs text-muted-foreground"
                >
                  +
                </span>
              ) : null}
              <kbd className="inline-flex min-h-6 min-w-6 items-center justify-center rounded-md border border-border bg-muted px-1.5 font-mono text-xs font-medium text-foreground">
                {entry.token}
              </kbd>
            </Fragment>
          ))}
        </span>

        <Button
          aria-label={
            recording
              ? t(m.dictationShortcutCancelAria)
              : t(m.dictationShortcutChangeAria)
          }
          data-testid="global-dictation-shortcut-change"
          disabled={controlsDisabled}
          onClick={handleToggleRecording}
          size="compact"
          tone={recording ? "primary" : "secondary"}
        >
          {recording
            ? t(m.dictationShortcutCancel)
            : t(m.dictationShortcutChange)}
        </Button>

        {isCustom ? (
          <Button
            aria-label={t(m.dictationShortcutResetAria)}
            data-testid="global-dictation-shortcut-reset"
            data-voice-risk="confirm"
            disabled={controlsDisabled}
            onClick={handleReset}
            size="compact"
            tone="ghost"
          >
            {t(m.dictationShortcutReset)}
          </Button>
        ) : null}
      </div>

      {recording ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="global-dictation-shortcut-prompt"
          role="status"
        >
          {t(m.dictationShortcutRecording)}
        </p>
      ) : null}

      {errorText ? (
        <p
          className="text-xs text-app-danger"
          data-testid="global-dictation-shortcut-error"
          role="alert"
        >
          {errorText}
        </p>
      ) : null}
    </div>
  );
}
