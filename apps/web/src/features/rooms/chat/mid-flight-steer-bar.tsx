import { SentIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { MessageComposition } from "./message-composer";
import { midFlightSteerMessages as m } from "./mid-flight-steer.messages";

export interface MidFlightSteerBarProps {
  onSendSteer: (composition: MessageComposition) => Promise<void> | void;
  roomKind?: "direct" | "room" | "thread";
  run: TeamHubRunStatus;
  tenantId: string;
}

const PRESET_CHIPS = [
  { id: "conclusion", message: m.presetConclusion },
  { id: "shorter", message: m.presetShorter },
  { id: "pause-context", message: m.presetPauseContext },
] as const;

export function buildSteerComposition(input: {
  agentDisplayName: string;
  agentId: string;
  roomKind: "direct" | "room" | "thread";
  tenantId: string;
  text: string;
}): MessageComposition {
  const trimmed = input.text.trim();
  const mentionPrefix = `@${input.agentDisplayName}`;
  const requiresMention =
    input.roomKind === "room" || input.roomKind === "thread";
  const needsMention =
    requiresMention &&
    !trimmed.toLowerCase().includes(mentionPrefix.toLowerCase());
  const body = needsMention ? `${mentionPrefix} ${trimmed}` : trimmed;
  const mentions = requiresMention
    ? [
        {
          display_name: input.agentDisplayName,
          id: input.agentId,
          kind: "agent" as const,
          tenant_id: input.tenantId,
        },
      ]
    : [];

  return {
    body,
    deliveryMode: "steer",
    files: [],
    mentions,
  };
}

/**
 * Compact in-place Mid-flight Steer bar directly above the main composer while
 * an Agent run is actively working. Keeps strictly three preset chips in one
 * horizontally scrollable row so narrow mobile screens never squash the editor.
 */
export function MidFlightSteerBar({
  onSendSteer,
  roomKind = "room",
  run,
  tenantId,
}: MidFlightSteerBarProps) {
  const t = useT();
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [steeredVisible, setSteeredVisible] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [customDraft, setCustomDraft] = useState("");
  const composingRef = useRef(false);

  useEffect(() => {
    if (!steeredVisible) return;
    const timer = window.setTimeout(() => setSteeredVisible(false), 3_000);
    return () => window.clearTimeout(timer);
  }, [steeredVisible]);

  const agent = run.agent;
  if (!agent?.id || !agent.display_name) {
    return null;
  }

  async function submitSteer(text: string, key: string) {
    if (pendingKey !== null) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    setPendingKey(key);
    setErrorText(null);
    setSteeredVisible(false);
    try {
      const composition = buildSteerComposition({
        agentDisplayName: agent.display_name,
        agentId: agent.id,
        roomKind,
        tenantId,
        text: trimmed,
      });
      await onSendSteer(composition);
      setSteeredVisible(true);
      if (key === "custom") {
        setCustomDraft("");
        setCustomOpen(false);
      }
    } catch (cause) {
      setErrorText(
        cause instanceof Error && cause.message.trim()
          ? cause.message
          : t(m.steerFailed),
      );
    } finally {
      setPendingKey(null);
    }
  }

  function handleCustomKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent.keyCode === 229
    ) {
      if (event.key === "Enter") {
        event.preventDefault();
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setCustomOpen(false);
    }
  }

  function handleCustomSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (composingRef.current) return;
    void submitSteer(customDraft, "custom");
  }

  return (
    <section
      aria-label={t(m.regionLabel)}
      className="mb-1.5 rounded-xl border border-border bg-app-surface-soft/80 px-2.5 py-1.5"
      data-testid="mid-flight-steer-bar"
    >
      <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto whitespace-nowrap">
        <span className="shrink-0 text-2xs font-medium text-app-muted">
          {t(m.label)}
        </span>
        {PRESET_CHIPS.map((chip) => {
          const label = t(chip.message);
          const isSending = pendingKey === chip.id;
          return (
            <button
              className={cn(
                "inline-flex min-h-11 shrink-0 items-center rounded-full border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors duration-150 motion-reduce:transition-none hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:min-h-7 sm:px-2.5",
                isSending && "opacity-60",
              )}
              data-testid={`mid-flight-steer-chip-${chip.id}`}
              data-voice-risk="never"
              disabled={pendingKey !== null}
              key={chip.id}
              onClick={() => void submitSteer(label, chip.id)}
              type="button"
            >
              {label}
            </button>
          );
        })}
        <button
          aria-expanded={customOpen}
          className="inline-flex min-h-11 shrink-0 items-center rounded-full px-2.5 text-xs text-app-muted transition-colors duration-150 motion-reduce:transition-none hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-7 sm:px-2"
          data-testid="mid-flight-steer-custom-toggle"
          data-voice-close={customOpen || undefined}
          onClick={() => {
            setCustomOpen((current) => !current);
            if (errorText) setErrorText(null);
          }}
          type="button"
        >
          {t(customOpen ? m.customClose : m.customToggle)}
        </button>
        {steeredVisible ? (
          <span
            className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-full bg-card px-2 py-0.5 text-2xs font-medium text-app-status-success-text"
            data-testid="mid-flight-steer-status"
            role="status"
          >
            <Icon icon={Tick02Icon} size={12} />
            <span>{t(m.steeredBadge)}</span>
          </span>
        ) : null}
      </div>

      {customOpen ? (
        <form
          className="mt-1.5 flex items-center gap-1.5"
          data-testid="mid-flight-steer-custom-form"
          onSubmit={handleCustomSubmit}
        >
          <input
            aria-label={t(m.customLabel, { name: agent.display_name })}
            className="min-h-11 min-w-0 flex-1 rounded-lg border border-border bg-card px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
            data-testid="mid-flight-steer-custom-input"
            disabled={pendingKey !== null}
            onChange={(event) => {
              setCustomDraft(event.target.value);
              if (errorText) setErrorText(null);
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onKeyDown={handleCustomKeyDown}
            placeholder={t(m.customPlaceholder, { name: agent.display_name })}
            type="text"
            value={customDraft}
          />
          <Button
            className="min-h-11 sm:min-h-8"
            data-testid="mid-flight-steer-custom-submit"
            data-voice-risk="never"
            disabled={pendingKey !== null || customDraft.trim().length === 0}
            size="compact"
            tone="secondary"
            type="submit"
          >
            <Icon icon={SentIcon} size={14} />
            <span>
              {t(pendingKey === "custom" ? m.customSending : m.customSend)}
            </span>
          </Button>
        </form>
      ) : null}

      {errorText ? (
        <p className="mt-1 text-xs text-app-danger" role="alert">
          {errorText}
        </p>
      ) : null}
    </section>
  );
}
