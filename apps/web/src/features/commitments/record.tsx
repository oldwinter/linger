import { useState } from "react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { Select, SelectItem } from "@/components/ui/select";
import { dashboardWorkItemPath } from "@/features/work-items/work-item-routes";
import { WORK_ITEM_TITLE_LIMIT } from "@/features/work-items/work-item-create-draft";
import { commonMessages as c } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { formatDateTime } from "@/lib/date-format";
import { commitmentMessages as m } from "./commitments.messages";
import {
  canMerge,
  sourcePath,
  sourceKey,
  type Commitment,
  type Excerpt,
} from "./ledger";

function Quote({
  source,
  tenantId,
  onClose,
}: {
  source: Excerpt;
  tenantId: string;
  onClose: () => void;
}) {
  const { t, language } = useTranslation();
  return (
    <blockquote className="space-y-1 border-l-2 border-border pl-3 text-sm">
      <p className="whitespace-pre-wrap break-words">{source.text}</p>
      <Link
        className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
        onClick={onClose}
        to={sourcePath(tenantId, source)}
      >
        {source.label} ·{" "}
        {t(m.origin, {
          speaker: source.speaker || t(m.unknown),
          time: formatDateTime(source.at, undefined, formatLocale(language)),
        })}
      </Link>
    </blockquote>
  );
}

function Editor({
  row,
  onUpdate,
  onCancel,
}: {
  row: Commitment;
  onUpdate: (row: Commitment) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [owner, setOwner] = useState(row.owner);
  const [action, setAction] = useState(row.action);
  const [due, setDue] = useState(row.due);
  const [lane, setLane] = useState(row.lane);
  const review = row.status === "review";
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!action.trim() || !owner.trim()) return;
        const sameOwner = owner.trim() === row.owner && lane === row.lane;
        onUpdate({
          ...row,
          action: action.trim(),
          owner: owner.trim(),
          due,
          lane,
          status: "active",
          ambiguous: false,
          ownerId: sameOwner ? row.ownerId : undefined,
          evidence: sameOwner ? row.evidence : undefined,
        });
      }}
    >
      <label className="block text-xs text-muted-foreground">
        {t(m.action)}
        <input
          className="ui-field-control mt-1 w-full text-foreground"
          value={action}
          required
          maxLength={WORK_ITEM_TITLE_LIMIT}
          onChange={(e) => setAction(e.target.value)}
        />
      </label>
      <div className="grid min-w-0 gap-2 sm:grid-cols-3">
        <label className="min-w-0 text-xs text-muted-foreground">
          {t(m.owner)}
          <input
            className="ui-field-control mt-1 w-full text-foreground"
            value={owner}
            required
            maxLength={160}
            onChange={(e) => setOwner(e.target.value)}
          />
        </label>
        <label className="min-w-0 text-xs text-muted-foreground">
          {t(m.due)}
          <input
            type="date"
            className="ui-field-control mt-1 min-w-0 w-full text-foreground"
            value={due}
            onChange={(e) => setDue(e.target.value)}
          />
        </label>
        <div className="min-w-0 text-xs text-muted-foreground">
          {t(m.lane)}
          <Select
            className="mt-1 w-full text-foreground"
            aria-label={t(m.lane)}
            disabled={!!row.taskId || !!row.evidence}
            value={lane}
            onValueChange={(v) => setLane(v === "mine" ? "mine" : "waiting")}
          >
            <SelectItem value="mine">{t(m.mine)}</SelectItem>
            <SelectItem value="waiting">{t(m.waiting)}</SelectItem>
          </Select>
        </div>
      </div>
      {row.ambiguous && !due && (
        <p className="text-xs text-muted-foreground">{t(m.unclear)}</p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="compact"
          type="submit"
          tone="primary"
          disabled={!action.trim() || !owner.trim()}
        >
          {t(review ? m.confirm : c.save)}
        </Button>
        <Button
          size="compact"
          tone="ghost"
          onClick={
            review ? () => onUpdate({ ...row, status: "ignored" }) : onCancel
          }
        >
          {t(review ? m.ignore : c.cancel)}
        </Button>
      </div>
    </form>
  );
}

export function RecordCard({
  row,
  rows,
  tenantId,
  onClose,
  update,
  onMerge,
  onForget,
  onTask,
  onLink,
}: {
  row: Commitment;
  rows: Commitment[];
  tenantId: string;
  onClose: () => void;
  update: (row: Commitment) => void;
  onMerge: (id: string) => void;
  onForget: () => void;
  onTask: () => void;
  onLink: () => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [forget, setForget] = useState(false);
  const review = row.status === "review";
  const active = row.status === "active";
  const targets = review ? rows.filter((r) => canMerge(row, r)) : [];
  return (
    <article className="min-w-0 space-y-3 break-words border-t border-border py-4">
      {!review && (
        <>
          <h3 className="font-semibold">{row.action}</h3>
          <p className="text-xs text-muted-foreground">
            {row.owner} · {row.due || t(m.noDate)} · {t(m[row.lane])}
            {!active && (
              <> · {t(row.status === "ignored" ? m.ignored : m.done)}</>
            )}
          </p>
        </>
      )}
      <details open={review} className="space-y-2">
        <summary className="cursor-pointer text-xs text-muted-foreground">
          {t(m.mentions, { count: String(row.mentions.length) })}
        </summary>
        {row.mentions.map((mention) => (
          <Quote
            key={JSON.stringify([
              sourceKey(mention),
              mention.originalAction,
              mention.text,
            ])}
            source={mention}
            tenantId={tenantId}
            onClose={onClose}
          />
        ))}
      </details>
      {(review || editing) && (
        <Editor
          row={row}
          onCancel={() => setEditing(false)}
          onUpdate={(next) => {
            setEditing(false);
            update(next);
          }}
        />
      )}
      {review && targets.length > 0 && (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">{t(m.merge)}</summary>
          <p className="py-2">{t(m.mergeHint)}</p>
          <div className="max-h-36 overflow-y-auto">
            {targets.map((target) => (
              <button
                type="button"
                className="block w-full rounded p-2 text-left text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                key={target.id}
                onClick={() => onMerge(target.id)}
              >
                {t(m.record, { owner: target.owner, action: target.action })} ·{" "}
                {target.due || t(m.noDate)}
              </button>
            ))}
          </div>
        </details>
      )}
      {row.evidence && (
        <div className="space-y-2 rounded-lg bg-muted/50 p-3">
          <Quote source={row.evidence} tenantId={tenantId} onClose={onClose} />
          {active && <p className="font-medium">{t(m.suggest)}</p>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {row.taskId && (
          <Link
            className="text-xs underline"
            to={dashboardWorkItemPath(tenantId, row.taskId)}
            onClick={onClose}
          >
            {t(m.openTask)}
          </Link>
        )}
        {active && !editing && (
          <>
            {row.lane === "mine" && !row.taskId && (
              <Button
                aria-label={t(a11y.createCommitmentTaskTarget, {
                  action: row.action,
                })}
                size="compact"
                onClick={onTask}
              >
                {t(m.task)}
              </Button>
            )}
            {row.lane === "waiting" && !row.evidence && (
              <Button
                aria-label={t(a11y.linkCommitmentEvidenceTarget, {
                  action: row.action,
                })}
                size="compact"
                onClick={onLink}
              >
                {t(m.link)}
              </Button>
            )}
            <Button
              aria-label={t(a11y.settleCommitmentTarget, {
                action: row.action,
              })}
              size="compact"
              tone={row.evidence ? "primary" : "secondary"}
              onClick={() => update({ ...row, status: "done" })}
            >
              {t(m.settle)}
            </Button>
            {row.evidence && (
              <Button
                aria-label={t(a11y.unlinkCommitmentEvidenceTarget, {
                  action: row.action,
                })}
                size="compact"
                tone="ghost"
                onClick={() => update({ ...row, evidence: undefined })}
              >
                {t(m.unlink)}
              </Button>
            )}
            <Button
              aria-label={t(a11y.editCommitmentTarget, { action: row.action })}
              size="compact"
              tone="ghost"
              onClick={() => setEditing(true)}
            >
              {t(c.edit)}
            </Button>
          </>
        )}
        {!active &&
          !review &&
          (forget ? (
            <>
              <p>{t(m.confirmForget)}</p>
              <Button
                aria-label={t(a11y.confirmForgetCommitmentTarget, {
                  action: row.action,
                })}
                data-voice-risk="never"
                size="compact"
                tone="danger"
                onClick={onForget}
              >
                {t(c.delete)}
              </Button>
              <Button size="compact" onClick={() => setForget(false)}>
                {t(c.cancel)}
              </Button>
            </>
          ) : (
            <>
              <Button
                aria-label={t(a11y.restoreCommitmentTarget, {
                  action: row.action,
                })}
                size="compact"
                onClick={() =>
                  update({
                    ...row,
                    status: row.status === "done" ? "active" : "review",
                  })
                }
              >
                {t(m.restore)}
              </Button>
              <Button
                aria-label={t(a11y.forgetCommitmentTarget, {
                  action: row.action,
                })}
                size="compact"
                tone="ghost"
                onClick={() => setForget(true)}
              >
                {t(m.forget)}
              </Button>
            </>
          ))}
      </div>
    </article>
  );
}
