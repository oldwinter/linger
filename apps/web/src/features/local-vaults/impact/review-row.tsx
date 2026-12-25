import { useState } from "react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { wikiTimelineMessages as reports } from "@/features/memory/wiki-timeline.messages";
import {
  computeInlineDiff,
  type InlineDiffSpan,
} from "@/features/wiki/wiki-diff";
import { wikiDocumentPath } from "@/features/wiki/wiki-routes";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { impactMessages as m } from "./impact.messages";
import { proposal, type Publication, type Scope } from "./model";
import type { Submit } from "./read";
import type { Review } from "./review";
import { Failure, lines } from "./shared";

function location(tenantId: string, publication: Publication) {
  if (publication.kind === "wiki")
    return wikiDocumentPath(tenantId, publication.id);
  const query = publication.kind === "daily" ? "day" : "week";
  return (
    "/t/" +
    encodeURIComponent(tenantId) +
    "/library/wiki/graph?" +
    query +
    "=" +
    publication.day
  );
}

function Highlight({ spans }: { spans: InlineDiffSpan[] }) {
  return (
    <p className="whitespace-pre-wrap text-sm leading-relaxed">
      {spans.map((span, index) =>
        span.kind === "removed" ? (
          <del
            key={index}
            className="bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]"
          >
            {span.text}
          </del>
        ) : span.kind === "added" ? (
          <ins
            key={index}
            className="bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
          >
            {span.text}
          </ins>
        ) : (
          <span key={index}>{span.text}</span>
        ),
      )}
    </p>
  );
}

function Evidence({ row }: { row: Review }) {
  const { item, delta } = row;
  const { quote, sourceVersion } = item.current;
  const t = useT();
  const diff =
    delta?.kind === "changed"
      ? computeInlineDiff(quote.text, delta.passage.text)
      : undefined;
  return (
    <div className="space-y-2 rounded-lg bg-muted/50 p-2.5 text-xs">
      <p className="font-mono" title={item.source.vaultId}>
        {item.source.relativePath}{" "}
        <span className="text-muted-foreground">
          · {item.source.vaultId.slice(-8)}
        </span>
      </p>
      <p className="text-muted-foreground">
        {t(m.cited, {
          lines: lines(quote),
          version: sourceVersion.slice(0, 10),
        })}
      </p>
      {diff ? (
        <Highlight spans={diff.beforeSpans} />
      ) : (
        <p className="whitespace-pre-wrap">{quote.text}</p>
      )}
      {delta?.kind === "changed" && diff && (
        <>
          <p className="text-muted-foreground">
            {t(m.latest, {
              lines: lines(delta.passage),
              version: delta.next.sourceVersion.slice(0, 10),
            })}
          </p>
          <Highlight spans={diff.afterSpans} />
        </>
      )}
      {delta?.kind === "moved" && (
        <p>{t(m.moved, { lines: lines(delta.passage) })}</p>
      )}
      {delta?.kind === "unchanged" && <p>{t(m.unchanged)}</p>}
      {delta?.kind === "unresolved" && <p>{t(m.unresolved)}</p>}
    </div>
  );
}

export function ReviewRow({
  row,
  scope,
  submit,
  linked,
}: {
  row: Review;
  scope: Scope;
  submit: Submit;
  linked: boolean;
}) {
  const { item, publication, delta, error, conflict, fingerprint } = row;
  const t = useT();
  const [remove, setRemove] = useState(false);
  const [draft, setDraft] = useState<string>();
  const deferred = Boolean(fingerprint && fingerprint === item.deferred);
  const locked = item.locked || publication?.locked;
  const visible = publication && (delta || fingerprint === "missing");
  const canEdit = !locked && !conflict && !!delta;
  const type =
    item.target.kind === "wiki"
      ? t(m.wiki)
      : t(
          item.target.kind === "daily"
            ? reports.dailyReport
            : reports.weeklyReport,
        );
  const suggestion =
    delta?.kind === "changed" ? (draft ?? proposal(item, delta.passage)) : "";
  const targetTitle = publication?.title || item.source.relativePath;
  return (
    <article className="min-w-0 space-y-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-baseline gap-2 text-xs font-medium">
        <span className="text-muted-foreground">{type}</span>
        {publication &&
          (linked ? (
            <Link
              className="text-sm underline underline-offset-2"
              to={location(scope.tenantId, publication)}
            >
              {publication.title}
            </Link>
          ) : (
            <span>{publication.title}</span>
          ))}
        <span className="font-mono">{lines(item.claim)}</span>
        {fingerprint && (
          <span className="rounded bg-secondary px-2 py-1">
            {t(deferred ? m.deferred : m.changed)}
          </span>
        )}
      </div>
      {error ? <Failure error={error} /> : null}
      {visible && (
        <>
          <blockquote className="whitespace-pre-wrap border-l-2 border-border pl-3 leading-relaxed">
            {item.claim.text}
          </blockquote>
          {conflict && (
            <p role="alert" className="text-xs text-app-danger">
              {t(m.edited)}
            </p>
          )}
          {publication.locked && <p className="text-xs">{t(m.pinned)}</p>}
          {item.locked && <p className="text-xs">{t(m.locked)}</p>}
          {item.current.revision && !conflict && (
            <div className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">
                {t(m.local)}
              </p>
              <p className="whitespace-pre-wrap">{item.current.revision}</p>
            </div>
          )}
          {!deferred && <Evidence row={row} />}
          {!deferred && delta?.kind === "changed" && (
            <label className="block space-y-1 text-xs">
              <span>{t(m.suggestion)}</span>
              <textarea
                className="block w-full rounded-lg border border-input bg-background p-2 text-sm"
                rows={3}
                value={suggestion}
                maxLength={4000}
                readOnly={!canEdit}
                onChange={(e) => setDraft(e.target.value)}
              />
            </label>
          )}
          <div className="flex flex-wrap gap-1.5">
            {!deferred && delta?.kind === "changed" && canEdit && (
              <Button
                aria-label={t(a11y.acceptImpactTarget, { title: targetTitle })}
                size="compact"
                tone="primary"
                data-voice-risk="never"
                disabled={!suggestion.trim() || suggestion.length > 4000}
                onClick={() =>
                  submit(item, {
                    kind: "accept",
                    text: suggestion,
                    version: delta.next.sourceVersion,
                  })
                }
              >
                {t(m.accept)}
              </Button>
            )}
            {fingerprint && (
              <Button
                aria-label={t(
                  deferred ? a11y.resumeImpactTarget : a11y.deferImpactTarget,
                  { title: targetTitle },
                )}
                size="compact"
                onClick={() =>
                  submit(item, {
                    kind: deferred ? "resume" : "defer",
                    fingerprint,
                  })
                }
              >
                {t(deferred ? m.resume : m.defer)}
              </Button>
            )}
            {item.previous && canEdit && (
              <Button
                aria-label={t(a11y.undoImpactTarget, { title: targetTitle })}
                size="compact"
                data-voice-risk="never"
                onClick={() => submit(item, { kind: "undo" })}
              >
                {t(m.undo)}
              </Button>
            )}
            <Button
              aria-label={t(
                item.locked ? a11y.unlockImpactTarget : a11y.lockImpactTarget,
                { title: targetTitle },
              )}
              size="compact"
              tone="ghost"
              data-voice-risk="never"
              onClick={() => submit(item, { kind: "lock" })}
            >
              {t(item.locked ? m.unlock : m.lock)}
            </Button>
          </div>
        </>
      )}
      {remove ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>{t(m.confirm)}</span>
          <Button
            aria-label={t(a11y.confirmForgetImpactTarget, {
              title: targetTitle,
            })}
            size="compact"
            tone="danger"
            data-voice-risk="never"
            onClick={() => submit(item, { kind: "forget" })}
          >
            {t(m.forget)}
          </Button>
          <Button size="compact" tone="ghost" onClick={() => setRemove(false)}>
            {t(commonMessages.cancel)}
          </Button>
        </div>
      ) : (
        <Button
          aria-label={t(a11y.forgetImpactTarget, { title: targetTitle })}
          size="compact"
          tone="ghost"
          onClick={() => setRemove(true)}
        >
          {t(m.forget)}
        </Button>
      )}
    </article>
  );
}
