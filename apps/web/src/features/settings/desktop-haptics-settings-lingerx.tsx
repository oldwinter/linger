import "@/app/library-surface.css";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import {
  desktopHaptics,
  invokeBridge,
  subscribeBridge,
  type DesktopHapticsBridge,
  type DesktopHapticsMode,
  type DesktopHapticsStateSnapshot,
} from "@/app/desktop-shell";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { syncHapticsState, triggerTogglePreview } from "@/lib/haptics-lingerx";

import { desktopHapticsLingerxMessages as m } from "./desktop-haptics-lingerx.messages";
import { SettingRow } from "./settings-ui";

const HAPTICS_OPTIONS = [
  { value: "edc", label: m.modeSmart },
  { value: "subtle", label: m.modeSubtle },
  { value: "off", label: m.modeOff },
] as const satisfies ReadonlyArray<{
  readonly value: DesktopHapticsMode;
  readonly label: (typeof m)[keyof typeof m];
}>;

/**
 * macOS-only General Settings row controlling trackpad tactile feedback tier
 * ("Smart (Recommended)", "Subtle", or "Off").
 * Hidden on Windows, Linux, and pure Web browsers with zero console warnings.
 */
export function DesktopHapticsSettingsLingerx({
  className,
}: {
  readonly className?: string;
}) {
  const t = useT();
  const labelId = useId();
  const [bridge] = useState<DesktopHapticsBridge | undefined>(desktopHaptics);
  const [state, setState] = useState<DesktopHapticsStateSnapshot | undefined>(
    undefined,
  );
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const revision = useRef(0);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      savingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const reqRev = revision.current;

    const off = subscribeBridge(() =>
      bridge.onState?.((next) => {
        if (!active || !next || typeof next !== "object") return;
        revision.current += 1;
        setState(next);
        syncHapticsState(next);
        setFailed(false);
      }),
    );

    void invokeBridge(() => bridge.getState())
      .then((initial) => {
        if (
          !active ||
          revision.current !== reqRev ||
          !initial ||
          typeof initial !== "object"
        ) {
          return;
        }
        revision.current += 1;
        setState(initial);
        syncHapticsState(initial);
      })
      .catch(() => undefined);

    return () => {
      active = false;
      off();
    };
  }, [bridge]);

  const selectMode = useCallback(
    async (mode: DesktopHapticsMode) => {
      if (!bridge || savingRef.current) return;
      savingRef.current = true;
      setFailed(false);
      setSaving(true);
      const before = revision.current;
      try {
        const next = await invokeBridge(() => bridge.setMode(mode));
        if (mountedRef.current && next && typeof next === "object") {
          if (revision.current === before) {
            revision.current += 1;
            setState(next);
            syncHapticsState(next);
          }
          if (next.supported && next.mode !== "off") {
            triggerTogglePreview(next.mode);
          }
        }
      } catch {
        if (mountedRef.current) setFailed(true);
      } finally {
        savingRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    },
    [bridge],
  );

  const handleRadioKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
      let nextIndex: number | undefined;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        nextIndex = (index + 1) % HAPTICS_OPTIONS.length;
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        nextIndex =
          (index - 1 + HAPTICS_OPTIONS.length) % HAPTICS_OPTIONS.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = HAPTICS_OPTIONS.length - 1;
      }
      if (nextIndex === undefined) return;
      event.preventDefault();
      const nextOption = HAPTICS_OPTIONS[nextIndex];
      if (!nextOption) return;
      void selectMode(nextOption.value);
      radioRefs.current[nextIndex]?.focus();
    },
    [selectMode],
  );

  if (!bridge || !state || !state.supported) return null;

  const title = t(m.title);
  const hasSelectedMode = HAPTICS_OPTIONS.some(
    (option) => option.value === state.mode,
  );

  return (
    <SettingRow
      className={className}
      data-testid="desktop-haptics-settings"
      description={t(m.description)}
      footer={
        failed ? (
          <p className="mt-2 text-xs text-app-danger" role="alert">
            {t(m.saveFailed)}
          </p>
        ) : undefined
      }
      label={<span id={labelId}>{title}</span>}
    >
      <div
        aria-labelledby={labelId}
        className="inline-flex w-fit max-w-full shrink-0 flex-wrap items-center gap-0.5 self-start rounded-lg bg-muted p-[3px] sm:self-auto"
        data-testid="desktop-haptics-radiogroup"
        role="radiogroup"
      >
        {HAPTICS_OPTIONS.map((option, index) => {
          const active = state.mode === option.value;
          const focusable = active || (!hasSelectedMode && index === 0);
          return (
            <button
              aria-checked={active}
              className={cn(
                "inline-flex min-h-7 shrink-0 items-center whitespace-nowrap rounded-md px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                active
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
              data-haptics-mode={option.value}
              data-testid={`desktop-haptics-option-${option.value}`}
              data-voice-risk="never"
              disabled={saving}
              key={option.value}
              onClick={() => void selectMode(option.value)}
              onKeyDown={(event) => handleRadioKeyDown(event, index)}
              ref={(node) => {
                radioRefs.current[index] = node;
              }}
              role="radio"
              tabIndex={focusable ? 0 : -1}
              type="button"
            >
              <span>{t(option.label)}</span>
            </button>
          );
        })}
      </div>
    </SettingRow>
  );
}
