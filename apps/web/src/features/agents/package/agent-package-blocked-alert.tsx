import { Alert02Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import type { AgentPackageBlockedResponse } from "./agent-package-api";
import { agentPackageMessages as m } from "./agent-package.messages";

export function AgentPackageBlockedAlert({
  mode,
  response,
}: {
  mode: "export" | "import";
  response: AgentPackageBlockedResponse;
}) {
  const t = useT();
  return (
    <div
      className="space-y-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3 text-xs"
      data-testid="agent-package-blocked-alert"
      role="alert"
    >
      <div className="flex items-start gap-2">
        <Icon
          className="mt-0.5 shrink-0 text-(--app-status-danger-text)"
          icon={Alert02Icon}
          size={15}
        />
        <div className="min-w-0">
          <p className="font-semibold text-(--app-status-danger-text)">
            {t(mode === "export" ? m.blockedExportTitle : m.blockedImportTitle)}
          </p>
          <p className="mt-0.5 text-app-body">{t(m.blockedDescription)}</p>
        </div>
      </div>

      {response.findings.length > 0 ? (
        <ul className="space-y-1 pl-5">
          {response.findings.map((finding, idx) => (
            <li
              className="min-w-0 list-disc break-all font-mono text-[11px] tabular-nums text-app-ink"
              key={`${finding.file}-${finding.line}-${finding.column}-${finding.rule}-${idx}`}
            >
              <span>
                {t(m.findingLocation, {
                  file: finding.file,
                  line: finding.line,
                  column: finding.column,
                  rule: finding.rule,
                })}
              </span>
              <span className="ml-1.5 inline-block rounded border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-1.5 py-0.5 text-[10px] font-medium uppercase text-(--app-status-danger-text)">
                {finding.severity}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
