import { ArrowRight01Icon, Settings01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Link, useInRouterContext } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import {
  DEFAULT_VOICE_SETTINGS,
  updateVoiceSettings,
  voiceSettingsQueryKey,
  voiceSettingsQueryOptions,
} from "@/features/voice-settings/voice-settings-queries";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import { voiceCallMessages as m } from "./voice-call-experience.messages";

const SPEED_PRESETS = [0.8, 1, 1.2, 1.4] as const;
const POPOVER_GAP_PX = 8;
const POPOVER_DEFAULT_WIDTH_PX = 256;

function isInsideNestedOwnedPopup(
  popover: HTMLElement | null,
  target: Node | null,
): boolean {
  if (!popover || !target) return false;
  const expandedControls = popover.querySelectorAll<HTMLElement>(
    '[aria-expanded="true"][aria-controls]',
  );
  for (const control of expandedControls) {
    const controlledId = control.getAttribute("aria-controls");
    if (!controlledId) continue;
    const controlled = document.getElementById(controlledId);
    if (controlled?.contains(target)) {
      return true;
    }
  }
  return false;
}

function hasTopMostOverlayAbove(popover: HTMLElement | null): boolean {
  if (!popover || typeof document === "undefined") return false;
  // Yield to an open nested Select/combobox dropdown owned by this popover.
  if (popover.querySelector('[aria-expanded="true"][aria-controls]')) {
    return true;
  }
  // Yield to any open native <dialog> that does not enclose this popover.
  for (const dialog of document.querySelectorAll("dialog[open]")) {
    if (!dialog.contains(popover)) {
      return true;
    }
  }
  // Yield to any modal or overlay rendered after this popover in DOM order.
  for (const overlay of document.querySelectorAll<HTMLElement>(
    '[aria-modal="true"], [role="dialog"], [role="menu"], [role="listbox"]',
  )) {
    if (overlay === popover || popover.contains(overlay)) continue;
    if (overlay.contains(popover)) continue;
    if (
      popover.compareDocumentPosition(overlay) &
      Node.DOCUMENT_POSITION_FOLLOWING
    ) {
      return true;
    }
  }
  return false;
}

function readSystemVoiceOptions(): readonly { id: string; label: string }[] {
  if (
    typeof window === "undefined" ||
    typeof window.speechSynthesis?.getVoices !== "function"
  ) {
    return [];
  }
  const voices = window.speechSynthesis.getVoices();
  const seen = new Set<string>();
  const options: { id: string; label: string }[] = [];
  for (const voice of voices) {
    const id = voice.voiceURI || voice.name;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    options.push({
      id,
      label: voice.lang ? `${voice.name} (${voice.lang})` : voice.name,
    });
    if (options.length >= 16) break;
  }
  return options;
}

function positionPopoverToAnchor(
  trigger: HTMLElement,
  popover: HTMLElement,
  align: "left" | "right",
) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const maxWidth = Math.max(0, vw - POPOVER_GAP_PX * 2);
  popover.style.maxWidth = `${maxWidth}px`;
  popover.style.maxHeight = `${Math.max(0, vh - POPOVER_GAP_PX * 2)}px`;
  const anchor = trigger.getBoundingClientRect();
  const box = popover.getBoundingClientRect();
  const width = Math.min(box.width || POPOVER_DEFAULT_WIDTH_PX, maxWidth);
  const height = box.height || 0;

  const desiredLeft = align === "right" ? anchor.right - width : anchor.left;
  const clampedLeft = Math.max(
    POPOVER_GAP_PX,
    Math.min(desiredLeft, vw - width - POPOVER_GAP_PX),
  );

  const spaceBelow = vh - anchor.bottom - POPOVER_GAP_PX * 2;
  const spaceAbove = anchor.top - POPOVER_GAP_PX * 2;
  const openAbove = height > spaceBelow && spaceAbove > spaceBelow;
  const desiredTop = openAbove
    ? anchor.top - height - POPOVER_GAP_PX
    : anchor.bottom + POPOVER_GAP_PX;
  const clampedTop = Math.max(
    POPOVER_GAP_PX,
    Math.min(desiredTop, vh - height - POPOVER_GAP_PX),
  );

  popover.style.left = `${clampedLeft}px`;
  popover.style.top = `${clampedTop}px`;
}

export interface VoiceCallAudioPopoverProps {
  readonly tenantId: string;
  readonly buttonClassName?: string;
  readonly align?: "left" | "right";
}

/**
 * Compact mid-call speech speed and voice tone popover shared by the
 * persistent topbar call capsule and the floating Voice Mode island.
 */
export function VoiceCallAudioPopover({
  align = "right",
  buttonClassName,
  tenantId,
}: VoiceCallAudioPopoverProps) {
  const t = useT();
  const inRouter = useInRouterContext();
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const restoreOpenerFocus = useCallback(() => {
    queueMicrotask(() => {
      const trigger = triggerRef.current;
      if (trigger && trigger.isConnected && !trigger.disabled) {
        trigger.focus();
      }
    });
  }, []);

  const closePopover = useCallback(
    (shouldRestoreFocus = false) => {
      setOpen(false);
      if (shouldRestoreFocus) {
        restoreOpenerFocus();
      }
    },
    [restoreOpenerFocus],
  );

  const settingsQuery = useQuery({
    ...(runtime
      ? voiceSettingsQueryOptions(runtime.client, tenantId)
      : {
          queryKey: voiceSettingsQueryKey(tenantId),
          queryFn: async () => DEFAULT_VOICE_SETTINGS,
        }),
    enabled: Boolean(runtime && tenantId && open),
  });

  const updateMutation = useMutation({
    mutationFn: async (patch: { tts_speed?: number; tts_voice?: string }) => {
      if (!runtime) throw new Error(t(m.audioSaveError));
      return updateVoiceSettings(runtime.client, tenantId, patch);
    },
    onSuccess: (updated) => {
      setSaveError(null);
      queryClient.setQueryData(voiceSettingsQueryKey(tenantId), updated);
    },
    onError: () => {
      setSaveError(t(m.audioSaveError));
    },
    onSettled: () => {
      updatingRef.current = false;
    },
  });
  const updatingRef = useRef(false);

  const commitVoiceSetting = (patch: {
    tts_speed?: number;
    tts_voice?: string;
  }) => {
    if (updatingRef.current || updateMutation.isPending) return;
    updatingRef.current = true;
    updateMutation.mutate(patch);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;

    const reposition = () => positionPopoverToAnchor(trigger, popover, align);
    reposition();
    // Portaling moves the controls past unrelated actions in the tab order.
    if (document.activeElement === trigger) {
      const selected = popover.querySelector<HTMLButtonElement>(
        'button[aria-pressed="true"]:enabled',
      );
      (selected ?? popover).focus({ preventScroll: true });
    }

    let throttleTimer: number | undefined;
    const scheduleReposition = () => {
      if (throttleTimer !== undefined) return;
      throttleTimer = window.setTimeout(() => {
        throttleTimer = undefined;
        reposition();
      }, 16);
    };

    const resizeObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(reposition)
        : undefined;
    resizeObserver?.observe(trigger);
    resizeObserver?.observe(popover);

    const voiceWindow = trigger.closest<HTMLElement>("[data-voice-window]");
    const mutationObserver =
      voiceWindow && typeof MutationObserver === "function"
        ? new MutationObserver(scheduleReposition)
        : undefined;
    if (voiceWindow) {
      mutationObserver?.observe(voiceWindow, {
        attributeFilter: ["style", "class"],
        attributes: true,
      });
    }

    window.addEventListener("resize", scheduleReposition);
    window.addEventListener("scroll", scheduleReposition, true);
    return () => {
      if (throttleTimer !== undefined) {
        window.clearTimeout(throttleTimer);
      }
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", scheduleReposition);
      window.removeEventListener("scroll", scheduleReposition, true);
    };
  }, [align, open, portalHost]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        (containerRef.current &&
          target &&
          containerRef.current.contains(target)) ||
        (popoverRef.current && target && popoverRef.current.contains(target)) ||
        isInsideNestedOwnedPopup(popoverRef.current, target)
      ) {
        return;
      }
      closePopover(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposition(event)) return;
      if (event.key !== "Escape") return;
      if (hasTopMostOverlayAbove(popoverRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      closePopover(true);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [closePopover, open]);

  const settings = settingsQuery.data ?? DEFAULT_VOICE_SETTINGS;
  const currentSpeed =
    settings.tts_speed ?? DEFAULT_VOICE_SETTINGS.tts_speed ?? 1;
  const currentVoice = settings.tts_voice ?? "";
  const voiceOptions = useMemo(
    () => (open ? readSystemVoiceOptions() : []),
    [open],
  );

  return (
    <div className="relative" ref={containerRef}>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t(m.capsuleAudioSettings)}
        className={cn(
          "grid size-7 place-items-center rounded-full text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus",
          open && "bg-app-hover text-app-ink",
          buttonClassName,
        )}
        data-testid="voice-call-audio-settings-trigger"
        onClick={(event) => {
          event.stopPropagation();
          if (open) {
            closePopover(false);
          } else {
            const host =
              event.currentTarget.closest<HTMLElement>("dialog[open]") ??
              document.body;
            setPortalHost(host);
            setOpen(true);
          }
        }}
        ref={triggerRef}
        title={t(m.capsuleAudioSettings)}
        type="button"
      >
        <Icon icon={Settings01Icon} size={14} />
      </button>

      {open && portalHost
        ? createPortal(
            <div
              aria-label={t(m.audioPopoverTitle)}
              className="app-popover-card fixed z-[120] w-64 max-w-[calc(100vw-16px)] overflow-y-auto rounded-2xl border border-app-border bg-app-surface p-3 shadow-lg"
              data-testid="voice-call-audio-popover"
              onPointerDown={(event) => event.stopPropagation()}
              ref={popoverRef}
              role="dialog"
              tabIndex={-1}
            >
              <div className="flex items-center justify-between gap-2 pb-2">
                <span className="text-xs font-semibold text-app-ink">
                  {t(m.audioPopoverTitle)}
                </span>
                {updateMutation.isPending ? (
                  <span className="text-[11px] text-app-muted">
                    {t(m.audioSaving)}
                  </span>
                ) : null}
              </div>

              <div className="space-y-3">
                <div>
                  <p className="mb-1.5 text-[11px] font-medium text-app-muted">
                    {t(m.audioSpeedLabel)}
                  </p>
                  <div
                    aria-label={t(m.audioSpeedLabel)}
                    className="grid grid-cols-4 gap-1 rounded-lg bg-app-surface-soft p-0.5"
                    role="group"
                  >
                    {SPEED_PRESETS.map((speed) => {
                      const active = Math.abs(currentSpeed - speed) < 0.05;
                      return (
                        <button
                          aria-pressed={active}
                          className={cn(
                            "rounded-md py-1 text-xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus",
                            active
                              ? "bg-app-surface text-app-ink shadow-xs"
                              : "text-app-muted hover:text-app-ink",
                          )}
                          data-testid={`voice-call-speed-${speed}`}
                          data-voice-risk="never"
                          disabled={updateMutation.isPending}
                          key={speed}
                          onClick={() =>
                            commitVoiceSetting({ tts_speed: speed })
                          }
                          type="button"
                        >
                          {`${speed}×`}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <p className="mb-1.5 text-[11px] font-medium text-app-muted">
                    {t(m.audioVoiceLabel)}
                  </p>
                  <Select
                    align="left"
                    aria-label={t(m.audioVoiceLabel)}
                    onValueChange={(value) => {
                      commitVoiceSetting({
                        tts_voice: value === "__default__" ? "" : value,
                      });
                    }}
                    value={currentVoice || "__default__"}
                    variant="pill"
                  >
                    <SelectItem value="__default__">
                      {t(m.audioVoiceDefault)}
                    </SelectItem>
                    {currentVoice &&
                    !voiceOptions.some(
                      (option) => option.id === currentVoice,
                    ) ? (
                      <SelectItem value={currentVoice}>
                        {currentVoice}
                      </SelectItem>
                    ) : null}
                    {voiceOptions.map((option) => (
                      <SelectItem key={option.id} value={option.id}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </Select>
                </div>

                {saveError ? (
                  <p className="text-[11px] text-app-danger" role="alert">
                    {saveError}
                  </p>
                ) : null}

                {inRouter ? (
                  <Link
                    className="flex items-center justify-between rounded-lg border border-app-border px-2.5 py-1.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink"
                    onClick={() => closePopover(false)}
                    to={`/t/${encodeURIComponent(tenantId)}/settings/voice`}
                  >
                    <span>{t(m.audioOpenFullSettings)}</span>
                    <Icon icon={ArrowRight01Icon} size={12} />
                  </Link>
                ) : null}
              </div>
            </div>,
            portalHost,
          )
        : null}
    </div>
  );
}
