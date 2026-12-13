import { useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";

import { crewMessages as m } from "./crew.messages";

export function CrewColdStartView({
  error,
  onSubmitGoal,
  submitting,
  suggestedPrompts = [],
}: {
  readonly error: boolean;
  readonly onSubmitGoal: (goal: string) => void;
  readonly submitting: boolean;
  readonly suggestedPrompts?: readonly string[];
}) {
  const t = useT();
  const [goal, setGoal] = useState("");

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = goal.trim();
    if (!trimmed || submitting) return;
    onSubmitGoal(trimmed);
  }

  return (
    <div className="space-y-3" data-testid="crew-cold-start-view">
      {suggestedPrompts.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {suggestedPrompts.map((prompt, index) => (
            <Button
              disabled={submitting}
              key={`${index}-${prompt}`}
              onClick={() => onSubmitGoal(prompt)}
              size="compact"
              tone="secondary"
            >
              {prompt}
            </Button>
          ))}
        </div>
      ) : null}

      <form className="space-y-2.5" onSubmit={handleSubmit}>
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-foreground">
            {t(m.coldStartInputLabel)}
          </span>
          <input
            className="w-full rounded-xl border border-input bg-card px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="crew-cold-start-input"
            disabled={submitting}
            maxLength={160}
            onChange={(event) => setGoal(event.target.value)}
            placeholder={t(m.coldStartInputPlaceholder)}
            type="text"
            value={goal}
          />
        </label>
        {error ? (
          <p className="text-xs text-(--app-status-danger-text)" role="alert">
            {t(m.coldStartFailed)}
          </p>
        ) : null}
        <div className="flex justify-end">
          <Button
            disabled={!goal.trim() || submitting}
            loading={submitting}
            tone="primary"
            type="submit"
          >
            {submitting ? t(m.coldStartSubmitting) : t(m.coldStartSubmit)}
          </Button>
        </div>
      </form>
    </div>
  );
}
