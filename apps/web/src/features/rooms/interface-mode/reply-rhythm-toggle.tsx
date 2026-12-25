import { useT } from "@/i18n/use-translation";

import { resolveLayoutPolicyFromContext } from "./layout-policy";
import { modeMessages as m } from "./mode.messages";
import { useInterfaceMode } from "./workspace-context";

/**
 * Quiet segmented pill shown in Everyday Mode direct Agent chats to toggle
 * between natural Detailed reading (default) and condensed Concise replies.
 */
export function ReplyRhythmToggle() {
  const mode = useInterfaceMode();
  const t = useT();
  if (!mode?.simple || !mode.setReplyRhythm) return null;
  const policy = resolveLayoutPolicyFromContext(mode);
  const rhythm =
    mode.replyRhythm ?? (policy.defaultNaturalReading ? "detailed" : "concise");
  return (
    <div
      aria-label={t(m.rhythmLabel)}
      className="inline-flex items-center rounded-full border border-app-border bg-app-surface-soft p-0.5 text-[11px]"
      data-testid="simple-reply-rhythm-toggle"
      role="group"
    >
      {(["concise", "detailed"] as const).map((option) => {
        const active = rhythm === option;
        return (
          <button
            aria-pressed={active}
            className={`rounded-full px-2 py-0.5 font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none ${
              active
                ? "bg-app-surface text-app-ink shadow-xs"
                : "text-app-muted hover:text-app-ink"
            }`}
            data-testid={`reply-rhythm-${option}`}
            data-voice-risk="never"
            key={option}
            onClick={() => mode.setReplyRhythm?.(option)}
            title={t(
              option === "concise" ? m.rhythmConciseHint : m.rhythmDetailedHint,
            )}
            type="button"
          >
            {t(option === "concise" ? m.rhythmConcise : m.rhythmDetailed)}
          </button>
        );
      })}
    </div>
  );
}
