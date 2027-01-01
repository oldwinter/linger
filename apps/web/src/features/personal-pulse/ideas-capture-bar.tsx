import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Idea01Icon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import type { FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";

import { personalPulseMessages as m } from "./personal-pulse.messages";
import { personalPulseV2Messages as v2m } from "./v2-lingerx/personal-pulse-v2.messages";

export interface IdeaCaptureDraft {
  readonly expanded: boolean;
  readonly firstStep: string;
  readonly summary: string;
  readonly tags: string;
  readonly title: string;
  readonly whyNow: string;
}

export function IdeasCaptureBar({
  canSubmit,
  captureDraft,
  isPending,
  onComposingChange,
  onSubmit,
  onToggleExpanded,
  onUpdateDraft,
}: {
  readonly canSubmit: boolean;
  readonly captureDraft: IdeaCaptureDraft;
  readonly isPending: boolean;
  readonly onComposingChange: (value: boolean) => void;
  readonly onSubmit: (event: FormEvent) => void;
  readonly onToggleExpanded: () => void;
  readonly onUpdateDraft: (patch: Partial<IdeaCaptureDraft>) => void;
}) {
  const { t } = useTranslation();
  return (
    <form
      className="rounded-xl border border-border bg-card p-3 transition-colors focus-within:border-border-hover"
      onSubmit={onSubmit}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-2.5 pl-1.5">
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={Idea01Icon}
            size={16}
          />
          <input
            className="w-full min-w-0 bg-transparent text-sm text-foreground placeholder:text-app-placeholder focus:outline-none"
            data-testid="ideas-capture-input"
            maxLength={140}
            onChange={(event) => onUpdateDraft({ title: event.target.value })}
            onCompositionEnd={() => onComposingChange(false)}
            onCompositionStart={() => onComposingChange(true)}
            placeholder={t(v2m.ideasCapturePlaceholder)}
            type="text"
            value={captureDraft.title}
          />
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <button
            aria-expanded={captureDraft.expanded}
            className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-app-surface-soft px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-voice-readonly=""
            onClick={onToggleExpanded}
            type="button"
          >
            {t(
              captureDraft.expanded
                ? v2m.ideasCaptureDetailsFold
                : v2m.ideasCaptureDetailsToggle,
            )}
            <Icon
              icon={captureDraft.expanded ? ArrowUp01Icon : ArrowDown01Icon}
              size={12}
            />
          </button>
          <Button
            className="rounded-lg"
            data-testid="ideas-capture-submit"
            data-voice-risk="confirm"
            disabled={!canSubmit || !captureDraft.title.trim()}
            loading={isPending}
            size="compact"
            tone="primary"
            type="submit"
          >
            {isPending ? null : <Icon icon={PlusSignIcon} size={13} />}
            {t(v2m.ideasCaptureSubmit)}
          </Button>
        </div>
      </div>

      {captureDraft.expanded ? (
        <div className="mt-3 grid gap-2.5 border-t border-border/70 pt-3 sm:grid-cols-2">
          <input
            className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none sm:col-span-2"
            maxLength={600}
            onChange={(event) => onUpdateDraft({ summary: event.target.value })}
            placeholder={t(m.captureSummaryPlaceholder)}
            type="text"
            value={captureDraft.summary}
          />
          <input
            className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none sm:col-span-2"
            maxLength={400}
            onChange={(event) => onUpdateDraft({ whyNow: event.target.value })}
            placeholder={t(m.captureWhyNowPlaceholder)}
            type="text"
            value={captureDraft.whyNow}
          />
          <input
            className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none"
            maxLength={320}
            onChange={(event) =>
              onUpdateDraft({ firstStep: event.target.value })
            }
            placeholder={t(m.captureFirstStepPlaceholder)}
            type="text"
            value={captureDraft.firstStep}
          />
          <input
            className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none"
            maxLength={120}
            onChange={(event) => onUpdateDraft({ tags: event.target.value })}
            placeholder={t(m.captureTagsPlaceholder)}
            type="text"
            value={captureDraft.tags}
          />
        </div>
      ) : null}
    </form>
  );
}
