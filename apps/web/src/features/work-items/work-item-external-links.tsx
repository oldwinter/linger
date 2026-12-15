import { ArrowUpRight01Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { actionCenterMessages as m } from "@/features/rooms/action-center/action-center.messages";
import type {
  TeamHubWorkItemExternalLink,
  TeamHubWorkItemExternalLinkKind,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

export const WORK_ITEM_EXTERNAL_LINK_KINDS: readonly TeamHubWorkItemExternalLinkKind[] =
  ["pr", "issue", "worktree", "herdr_terminal", "url"];

function humanizeToken(raw: string): string {
  const cleaned = raw
    .trim()
    .replaceAll(/[_-]+/gu, " ")
    .replaceAll(/\s+/gu, " ");
  if (!cleaned) return "";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/** Validates an external URL and allows only well-formed http(s) URLs with a hostname. */
export function safeExternalHttpUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^https?:\/\/[^/\s]\S*$/iu.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname
      ? trimmed
      : undefined;
  } catch {
    return undefined;
  }
}

/** Localizes structured Work Item external link kinds (`pr`, `issue`, `worktree`, `herdr_terminal`, `url`). */
export function externalLinkKindLabel(
  kind: TeamHubWorkItemExternalLinkKind,
  t: Translate,
): string {
  switch (kind) {
    case "pr":
      return t(m.linkKindPr);
    case "issue":
      return t(m.linkKindIssue);
    case "worktree":
      return t(m.linkKindWorktree);
    case "herdr_terminal":
      return t(m.linkKindTerminal);
    case "url":
      return t(m.linkKindUrl);
  }
}

/** Localizes structured external link status tokens (`checks_pending`, `merged`, etc.). */
export function formatExternalLinkStatus(status: string, t: Translate): string {
  switch (status.trim().toLowerCase()) {
    case "checks_pending":
      return t(m.linkStatusChecksPending);
    case "checks_passed":
    case "passed":
    case "passing":
      return t(m.linkStatusChecksPassed);
    case "checks_failed":
    case "failed":
    case "failing":
      return t(m.linkStatusChecksFailed);
    case "open":
      return t(m.linkStatusOpen);
    case "closed":
      return t(m.linkStatusClosed);
    case "merged":
      return t(m.linkStatusMerged);
    case "draft":
      return t(m.linkStatusDraft);
    case "blocked":
      return t(m.linkStatusBlocked);
    case "running":
      return t(m.linkStatusRunning);
    case "pending":
      return t(m.linkStatusPending);
    case "in_progress":
      return t(m.linkStatusInProgress);
    case "ready":
      return t(m.linkStatusReady);
    case "waiting":
      return t(m.linkStatusWaiting);
    case "approved":
      return t(m.linkStatusApproved);
    case "changes_requested":
      return t(m.linkStatusChangesRequested);
    default:
      return humanizeToken(status);
  }
}

function formatWakeSourceRef(rawRef: string, t: Translate): string {
  const trimmed = rawRef.trim();
  const prMatch = /^pr[#/](.+)$/iu.exec(trimmed);
  if (prMatch) return `${t(m.linkKindPr)} #${prMatch[1]}`;
  const issueMatch = /^issue[#/](.+)$/iu.exec(trimmed);
  if (issueMatch) return `${t(m.linkKindIssue)} #${issueMatch[1]}`;
  return trimmed;
}

/** Localizes structured Work Item wake sources (e.g. `quota_reset`, `github:pr#402`). */
export function formatWakeSource(source: string, t: Translate): string {
  const trimmed = source.trim();
  if (!trimmed) return "";

  const normalized = trimmed.toLowerCase();
  const providerLabel = (token: string): string | undefined => {
    switch (token) {
      case "quota_reset":
        return t(m.wakeSourceQuotaReset);
      case "approval":
      case "decision":
        return t(m.wakeSourceApproval);
      case "manual":
        return t(m.wakeSourceManual);
      case "schedule":
      case "timer":
      case "routine":
        return t(m.wakeSourceSchedule);
      case "webhook":
        return t(m.wakeSourceWebhook);
      case "interrupt_recovery":
      case "restart_recovery":
      case "process_interrupted":
        return t(m.wakeSourceInterruptRecovery);
      case "email":
      case "mail":
        return t(m.wakeSourceEmail);
      case "terminal":
      case "herdr":
      case "herdr_core":
      case "herdr_terminal":
        return t(m.wakeSourceTerminal);
      case "github":
        return "GitHub";
      case "linear":
        return "Linear";
      case "slack":
        return "Slack";
      case "gmail":
        return "Gmail";
      default:
        return undefined;
    }
  };

  const direct = providerLabel(normalized);
  if (direct) return direct;

  const colonIndex = trimmed.indexOf(":");
  if (colonIndex > 0) {
    const prefix = trimmed.slice(0, colonIndex).trim().toLowerCase();
    const rest = trimmed.slice(colonIndex + 1).trim();
    const provider = providerLabel(prefix) ?? humanizeToken(prefix);
    if (!rest) return provider;
    return t(m.wakeSourceProviderRef, {
      provider,
      ref: formatWakeSourceRef(rest, t),
    });
  }

  return humanizeToken(trimmed);
}

/** Localized chips for Work Item external links shared by Action Center and Work Item details. */
export function ExternalLinkChips({
  className,
  links,
}: {
  className?: string;
  links?: readonly TeamHubWorkItemExternalLink[];
}) {
  const { t } = useTranslation();
  if (!links?.length) return null;

  return (
    <ul className={cn("mt-2 flex flex-wrap gap-1.5", className)}>
      {links.map((link, index) => {
        const key = `${link.kind}:${link.ref ?? link.url ?? link.label}:${index}`;
        const safeUrl = safeExternalHttpUrl(link.url);
        const content = (
          <>
            <span className="font-semibold uppercase text-app-subtle">
              {externalLinkKindLabel(link.kind, t)}
            </span>
            <span className="truncate font-medium text-foreground">
              {link.label}
            </span>
            {link.status ? (
              <span className="rounded bg-app-surface-soft px-1 py-0.5 text-[10px] text-app-muted">
                {formatExternalLinkStatus(link.status, t)}
              </span>
            ) : null}
            {safeUrl ? (
              <Icon
                className="shrink-0 text-app-muted"
                icon={ArrowUpRight01Icon}
                size={11}
              />
            ) : null}
          </>
        );
        return (
          <li className="max-w-full" key={key}>
            {safeUrl ? (
              <a
                className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 text-2xs transition-colors hover:border-border-hover hover:bg-app-hover"
                href={safeUrl}
                rel="noopener noreferrer"
                target="_blank"
                title={link.summary ?? link.ref ?? link.label}
              >
                {content}
              </a>
            ) : (
              <span
                className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 text-2xs"
                title={link.summary ?? link.ref ?? link.label}
              >
                {content}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
