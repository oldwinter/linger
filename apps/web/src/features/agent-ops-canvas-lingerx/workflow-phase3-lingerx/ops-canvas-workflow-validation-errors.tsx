import { Alert02Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import type { OpsCanvasWorkflowValidationIssue } from "../ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./ops-canvas-phase3.messages";
import { describeWorkflowValidationIssue } from "./ops-canvas-workflow-model";

export function WorkflowValidationErrorsBox({
  issues,
}: {
  readonly issues: readonly OpsCanvasWorkflowValidationIssue[];
}) {
  const t = useT();
  return (
    <section
      className="space-y-2 rounded-2xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3 text-xs"
      data-testid="ops-canvas-workflow-validation-errors"
      role="alert"
    >
      <div className="flex items-center gap-1.5 font-semibold text-(--app-status-danger-text)">
        <Icon icon={Alert02Icon} size={14} />
        <span>
          {t(p3.importValidationFailedTitle, { count: issues.length })}
        </span>
      </div>
      <ul className="space-y-1.5">
        {issues.map((issue) => (
          <li
            className="rounded-xl border border-(--app-status-danger-border) bg-app-surface px-2.5 py-2"
            data-validation-code={issue.code}
            key={`${issue.field}:${issue.code}:${issue.message}`}
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="rounded border border-border bg-app-surface-soft px-1.5 py-0.5 font-mono text-2xs text-app-muted">
                {issue.field}
              </span>
              <span className="font-medium text-(--app-status-danger-text)">
                {describeWorkflowValidationIssue(issue, t)}
              </span>
            </div>
            {issue.message ? (
              <p className="mt-1 text-2xs leading-4 text-app-muted">
                {issue.message}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
