import { Alert02Icon, Shield01Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import type { AgentPackageBlockedResponse } from "./agent-package-api";
import { isPlainRecord, safeString } from "./agent-package-guards";
import { agentPackageMessages as m } from "./agent-package.messages";

function resolveFindingSeverityLabel(
  severity: string | undefined,
  t: ReturnType<typeof useT>,
): string {
  if (typeof severity !== "string") return "";
  switch (severity.toLowerCase()) {
    case "critical":
      return t(m.findingSeverityCritical);
    case "high":
      return t(m.findingSeverityHigh);
    case "medium":
      return t(m.findingSeverityMedium);
    case "low":
      return t(m.findingSeverityLow);
    default:
      return severity ?? "";
  }
}

export function AgentPackageBlockedAlert({
  mode,
  onRedactAndExport,
  redacting = false,
  response,
}: {
  mode: "export" | "import";
  onRedactAndExport?: () => void;
  redacting?: boolean;
  response: AgentPackageBlockedResponse;
}) {
  const t = useT();
  const findings = Array.isArray(response?.findings)
    ? response.findings.filter((finding) => isPlainRecord(finding))
    : [];
  return (
    <div
      className="space-y-3 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3.5 text-xs"
      data-testid="agent-package-blocked-alert"
      role="alert"
    >
      <div className="flex items-start gap-2.5">
        <Icon
          className="mt-0.5 shrink-0 text-(--app-status-danger-text)"
          icon={Alert02Icon}
          size={15}
        />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-(--app-status-danger-text)">
            {t(mode === "export" ? m.blockedExportTitle : m.blockedImportTitle)}
          </p>
          <p className="mt-0.5 leading-relaxed text-app-body">
            {t(m.blockedDescription)}
          </p>
        </div>
      </div>

      {findings.length > 0 ? (
        <ul className="space-y-2">
          {findings.map((finding, idx) => {
            const findingFile = safeString(finding.file);
            const findingRule = safeString(finding.rule);
            const findingLine =
              typeof finding.line === "number" ||
              typeof finding.line === "string"
                ? finding.line
                : "";
            const findingColumn =
              typeof finding.column === "number" ||
              typeof finding.column === "string"
                ? finding.column
                : "";
            const redactedSnippet = safeString(finding.redacted_snippet);
            return (
              <li
                className="space-y-1.5 rounded-lg border border-(--app-status-danger-border)/70 bg-background/80 p-2.5"
                key={`${findingFile}-${findingLine}-${findingColumn}-${findingRule}-${idx}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 break-all font-mono text-[11px] tabular-nums text-foreground">
                    {t(m.findingLocation, {
                      file: findingFile,
                      line: findingLine,
                      column: findingColumn,
                      rule: findingRule,
                    })}
                  </span>
                  <span
                    className="inline-block shrink-0 rounded border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-1.5 py-0.5 text-[10px] font-medium text-(--app-status-danger-text)"
                    data-testid="agent-package-finding-severity"
                  >
                    {resolveFindingSeverityLabel(finding.severity, t)}
                  </span>
                </div>
                {redactedSnippet ? (
                  <pre
                    className="overflow-x-auto rounded-md border border-border/70 bg-muted/45 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-foreground"
                    data-testid="agent-package-redacted-snippet"
                  >
                    {redactedSnippet}
                  </pre>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {mode === "export" && onRedactAndExport ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-(--app-status-danger-border)/50 pt-2.5">
          <p className="min-w-0 flex-1 text-[11px] leading-relaxed text-app-body">
            {t(m.autoRedactHint)}
          </p>
          <Button
            className="shrink-0"
            data-testid="agent-package-auto-redact-button"
            data-voice-risk="never"
            disabled={redacting}
            loading={redacting}
            onClick={onRedactAndExport}
            size="compact"
            tone="primary"
            type="button"
          >
            <Icon icon={Shield01Icon} size={13} />
            {t(redacting ? m.autoRedactingAction : m.autoRedactAction)}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
