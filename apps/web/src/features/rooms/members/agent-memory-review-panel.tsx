import { useId, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Select, SelectItem } from "@/components/ui/select";
import type {
  TeamHubAgentMemoryRevision,
  TeamHubAgentMemoryState,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useTranslation, useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { formatDateTime } from "@/lib/date-format";

import { memoryConflicts, type Fact, type Review } from "./agent-memory-review";
import { memoryReviewMessages as m } from "./agent-memory-review.messages";
import { agentMemoryMessages } from "./agent-memory.messages";

interface DisplayProps {
  roomId?: string;
  sourceLabel: (revision: TeamHubAgentMemoryRevision) => string | null;
}
type ReviewProps = DisplayProps & {
  save: (review: Review) => void;
  busy: boolean;
};

function Source({
  fact,
  scope,
  sourceLabel,
}: Pick<DisplayProps, "sourceLabel"> & { fact: Fact; scope: string }) {
  const { language, t } = useTranslation();
  const source = fact.origin && sourceLabel(fact.origin);
  return (
    <span className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
      <span className="block text-[11px] text-muted-foreground">
        {t(m.original, {
          line: fact.line + 1,
          section: fact.section || t(agentMemoryMessages.title),
        })}
      </span>
      <bdi className="block whitespace-pre-wrap font-medium text-foreground">
        {fact.text}
      </bdi>
      <span className="block text-[11px] text-muted-foreground">
        {source && fact.origin
          ? t(m.origin, {
              source,
              revision: fact.origin.revision,
              date: formatDateTime(
                fact.origin.created_at,
                undefined,
                formatLocale(language),
              ),
            })
          : t(m.unknown)}
      </span>
      <span className="block text-[11px] font-medium text-foreground">
        {scope}
      </span>
    </span>
  );
}

function Comparison({
  facts,
  roomId,
  sourceLabel,
  busy,
  save,
  review,
  undo,
}: ReviewProps & {
  facts: Fact[];
  review?: Review;
  undo?: (id: string) => void;
}) {
  const t = useT();
  const name = useId();
  const [action, setAction] = useState<Review["action"] | "">("");
  const [selected, setSelected] = useState("");
  const [correction, setCorrection] = useState("");
  const choice = review?.action ?? action;
  const winner = review?.fact_ids[0] ?? selected;
  const choose = choice === "keep_one" || choice === "scope";
  const canApply =
    action &&
    (!choose || selected) &&
    (action !== "correct" || correction.trim());
  const scopeFor = (fact: Fact) => {
    if (choice === "correct") return t(m.ignored);
    if (!choose || !winner) return t(m.agent);
    if (choice === "keep_one")
      return winner === fact.id ? t(m.agent) : t(m.ignored);
    if (winner !== fact.id) return t(m.elsewhere);
    return review?.room_id && review.room_id !== roomId
      ? t(m.roomId, { room: review.room_id })
      : t(m.room);
  };
  const apply = () => {
    if (!action || !canApply) return;
    const ids = facts.map((f) => f.id);
    save({
      action,
      fact_ids: choose
        ? [selected, ...ids.filter((id) => id !== selected)]
        : ids,
      ...(action === "correct" ? { correction: correction.trim() } : {}),
      ...(action === "scope" && roomId ? { room_id: roomId } : {}),
    });
  };
  const reset = () => {
    setAction("");
    setSelected("");
    setCorrection("");
  };
  const safeTopic = compactAriaTarget(facts[0]?.topic || facts[0]?.text);
  return (
    <fieldset
      disabled={busy}
      className="min-w-0 space-y-2 rounded-xl border border-border bg-background p-2.5"
    >
      <legend className="max-w-full px-1 font-medium [overflow-wrap:anywhere]">
        {review
          ? t(review.action === "defer" ? m.deferred : m.resolved)
          : facts[0]?.topic || t(m.manual)}
      </legend>
      {choose && !review ? (
        <p className="text-muted-foreground">
          {t(choice === "scope" ? m.scopeHint : m.pick)}
        </p>
      ) : null}
      {facts.map((fact) => {
        const source = (
          <Source
            fact={fact}
            scope={scopeFor(fact)}
            sourceLabel={sourceLabel}
          />
        );
        return choose && !review ? (
          <label
            key={fact.id}
            className="flex cursor-pointer items-start gap-2 rounded-lg bg-muted/50 p-2"
          >
            <input
              className="mt-1 shrink-0"
              type="radio"
              name={name}
              checked={selected === fact.id}
              onChange={() => setSelected(fact.id)}
            />
            {source}
          </label>
        ) : (
          <div className="flex rounded-lg bg-muted/40 p-2" key={fact.id}>
            {source}
          </div>
        );
      })}
      {review ? (
        <>
          {review.correction ? (
            <p className="font-medium [overflow-wrap:anywhere]">
              {review.correction}
            </p>
          ) : null}
          <Button
            aria-label={
              safeTopic
                ? t(uxa.undoMemoryReviewTarget, { topic: safeTopic })
                : undefined
            }
            data-voice-risk="never"
            size="compact"
            disabled={busy}
            onClick={() => {
              if (review.id) undo?.(review.id);
            }}
          >
            {t(m.undo)}
          </Button>
        </>
      ) : facts.length > 20 ? (
        <p>{t(m.tooMany)}</p>
      ) : (
        <>
          {!action ? (
            <>
              <p>{t(m.decision)}</p>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  aria-label={
                    safeTopic
                      ? t(uxa.keepMemoryConflictTarget, { topic: safeTopic })
                      : undefined
                  }
                  size="compact"
                  onClick={() => setAction("keep_one")}
                >
                  {t(m.keep)}
                </Button>
                {facts.length === 2 && roomId ? (
                  <Button
                    aria-label={
                      safeTopic
                        ? t(uxa.scopeMemoryConflictTarget, { topic: safeTopic })
                        : undefined
                    }
                    size="compact"
                    onClick={() => setAction("scope")}
                  >
                    {t(m.scope)}
                  </Button>
                ) : null}
                <Button
                  aria-label={
                    safeTopic
                      ? t(uxa.correctMemoryConflictTarget, { topic: safeTopic })
                      : undefined
                  }
                  size="compact"
                  onClick={() => setAction("correct")}
                >
                  {t(m.correct)}
                </Button>
                <Button
                  aria-label={
                    safeTopic
                      ? t(uxa.deferMemoryConflictTarget, { topic: safeTopic })
                      : undefined
                  }
                  size="compact"
                  onClick={() => setAction("defer")}
                >
                  {t(m.defer)}
                </Button>
              </div>
              {!roomId && facts.length === 2 ? (
                <p className="text-muted-foreground">{t(m.needRoom)}</p>
              ) : null}
            </>
          ) : (
            <>
              {action === "correct" ? (
                <label className="block">
                  {t(m.correction)}
                  <input
                    type="text"
                    maxLength={500}
                    className="mt-1 h-8 w-full rounded-lg border border-border bg-background px-2 text-xs"
                    onChange={(event) => setCorrection(event.target.value)}
                    value={correction}
                  />
                </label>
              ) : null}
              {action === "defer" ? <p>{t(m.deferHint)}</p> : null}
              <div className="flex flex-wrap justify-end gap-2">
                <Button size="compact" onClick={reset}>
                  {t(m.cancel)}
                </Button>
                <Button
                  data-voice-risk="never"
                  size="compact"
                  tone="primary"
                  disabled={!canApply || busy}
                  onClick={apply}
                >
                  {t(m.apply)}
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </fieldset>
  );
}

function ManualComparison({
  facts,
  ...props
}: ReviewProps & { facts: Fact[] }) {
  const t = useT();
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const a = facts.find((f) => f.id === first);
  const b = facts.find((f) => f.id === second);
  return (
    <details className="min-w-0 space-y-2">
      <summary className="cursor-pointer font-medium">{t(m.manual)}</summary>
      {[true, false].map((isFirst) => (
        <div key={isFirst ? "a" : "b"}>
          {t(isFirst ? m.first : m.second)}
          <Select
            aria-label={t(isFirst ? m.first : m.second)}
            className="mt-1 w-full"
            disabled={props.busy || (!isFirst && !a)}
            value={isFirst ? first : second}
            onValueChange={(value) => {
              if (isFirst) {
                setFirst(value);
                setSecond("");
              } else setSecond(value);
            }}
          >
            <SelectItem value="">{t(m.choose)}</SelectItem>
            {facts.map((fact) => (
              <SelectItem
                disabled={!isFirst && fact.value_key === a?.value_key}
                key={fact.id}
                value={fact.id}
              >
                {fact.text}
              </SelectItem>
            ))}
          </Select>
        </div>
      ))}
      {a && b && a.value_key !== b.value_key ? (
        <Comparison {...props} key={a.id + b.id} facts={[a, b]} />
      ) : null}
    </details>
  );
}

export function MemoryReviewPanel({
  state,
  history,
  dirty,
  open,
  toggle,
  undo,
  loading,
  error,
  retry,
  ...props
}: ReviewProps & {
  state: TeamHubAgentMemoryState;
  history: TeamHubAgentMemoryRevision[];
  dirty: boolean;
  open: boolean;
  toggle: () => void;
  undo: (id: string) => void;
  loading: boolean;
  error: boolean;
  retry: () => void;
}) {
  const t = useT();
  const panelId = useId();
  const { facts, available, conflicts } = useMemo(
    () => memoryConflicts(state, open ? history : []),
    [state, open, history],
  );
  const saved = state.reviews ?? [];
  return (
    <div className="min-w-0 rounded-xl bg-app-surface text-xs text-foreground shadow-outline">
      <button
        className="flex w-full flex-wrap items-center justify-between gap-1 rounded-xl px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-expanded={open}
        aria-controls={panelId}
        type="button"
        onClick={toggle}
      >
        <span className="font-medium">{t(m.title)}</span>
        <span className="text-[11px] text-muted-foreground">
          {t(m.counts, { open: conflicts.length, saved: saved.length })}
        </span>
      </button>
      <div
        id={panelId}
        hidden={!open}
        className="space-y-3 px-2.5 pb-3"
        key={state.revision}
      >
        {!open ? null : dirty ? (
          <p role="status">{t(m.dirty)}</p>
        ) : loading ? (
          <p role="status">{t(agentMemoryMessages.loading)}</p>
        ) : error ? (
          <div role="alert">
            {t(agentMemoryMessages.loadError)}{" "}
            <Button onClick={retry} size="compact">
              {t(agentMemoryMessages.retry)}
            </Button>
          </div>
        ) : (
          <>
            {conflicts.length || !saved.length ? (
              <p className="text-muted-foreground">
                {t(conflicts.length ? m.hint : m.empty)}
              </p>
            ) : null}
            {conflicts.length || saved.length || available.length >= 2 ? (
              <p className="text-muted-foreground">{t(m.locked)}</p>
            ) : null}
            {conflicts.map((group) => (
              <Comparison key={group[0]?.id} {...props} facts={group} />
            ))}
            {available.length >= 2 ? (
              <ManualComparison {...props} facts={available} />
            ) : null}
            {saved.map((review) => (
              <Comparison
                key={review.id}
                {...props}
                review={review}
                facts={review.fact_ids.flatMap((id) => facts.get(id) ?? [])}
                undo={undo}
              />
            ))}
          </>
        )}
      </div>
    </div>
  );
}
