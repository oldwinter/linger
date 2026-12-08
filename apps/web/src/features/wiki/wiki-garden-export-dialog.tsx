import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Download04Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { WikiMarkdownDiffView, type WikiDiffViewMode } from "./wiki-diff-view";
import { wikiLivingMessages as m } from "./wiki-living.messages";

export type WikiGardenLinkFormat = components["schemas"]["WikiSyncLinkFormat"];
export type WikiGardenExportPage =
  components["schemas"]["WikiGardenExportPage"];
export type WikiGardenBlockedResponse =
  components["schemas"]["WikiGardenBlockedResponse"];
export type WikiGardenExportOutcome =
  | { readonly blocked: false; readonly page: WikiGardenExportPage }
  | { readonly blocked: true; readonly response: WikiGardenBlockedResponse };

type PreviewTab = "diff" | "markdown";
type CopyState = "idle" | "copied" | "failed";

const COPY_FEEDBACK_MS = 1800;

function redactionKindMessage(kind: string) {
  switch (kind) {
    case "internal_frontmatter":
      return m.gardenRedactionInternalFrontmatter;
    case "teamhub_links":
      return m.gardenRedactionTeamhubLinks;
    case "internal_citations":
      return m.gardenRedactionInternalCitations;
    case "personal_emails":
      return m.gardenRedactionPersonalEmails;
    case "phone_numbers":
      return m.gardenRedactionPhoneNumbers;
    case "internal_ids":
      return m.gardenRedactionInternalIds;
    case "internal_addresses":
      return m.gardenRedactionInternalAddresses;
    case "private_contacts":
      return m.gardenRedactionPrivateContacts;
    case "private_source_entries":
      return m.gardenRedactionPrivateSourceEntries;
    default:
      return null;
  }
}

function severityMessage(severity: string) {
  switch (severity.trim().toLowerCase()) {
    case "critical":
      return m.gardenSeverityCritical;
    case "high":
      return m.gardenSeverityHigh;
    case "medium":
      return m.gardenSeverityMedium;
    case "low":
      return m.gardenSeverityLow;
    default:
      return null;
  }
}

function secretRuleMessage(rule: string) {
  switch (rule.trim().toLowerCase()) {
    case "openai_api_key":
      return m.gardenRuleOpenaiApiKey;
    case "anthropic_api_key":
      return m.gardenRuleAnthropicApiKey;
    case "github_token":
      return m.gardenRuleGithubToken;
    case "slack_token":
      return m.gardenRuleSlackToken;
    case "aws_access_key":
      return m.gardenRuleAwsAccessKey;
    case "pem_private_key":
    case "private_key_block":
      return m.gardenRulePrivateKey;
    case "linger_credential":
      return m.gardenRuleLingerCredential;
    case "jwt_token":
      return m.gardenRuleJwtToken;
    case "bearer_token":
      return m.gardenRuleBearerToken;
    case "url_credentials":
      return m.gardenRuleUrlCredentials;
    case "url_secret_query_param":
      return m.gardenRuleUrlSecretParam;
    case "env_secret_assignment":
      return m.gardenRuleEnvSecret;
    case "high_entropy_secret":
      return m.gardenRuleHighEntropy;
    case "encoded_secret":
      return m.gardenRuleEncodedSecret;
    case "linger_context_token":
      return m.gardenRuleContextToken;
    case "playwright_extension_token":
      return m.gardenRulePlaywrightToken;
    case "http_cookie_header":
      return m.gardenRuleCookieHeader;
    case "proxy_authorization_header":
      return m.gardenRuleProxyAuthHeader;
    case "inline_data_uri_secret_blob":
      return m.gardenRuleInlineSecretBlob;
    default:
      return null;
  }
}

function formatMaskedLocation(raw: string, t: ReturnType<typeof useT>): string {
  return raw.replace(/\[redacted (\d+) chars\]/giu, (_, count: string) =>
    t(m.gardenMaskedChars, { count }),
  );
}

function GardenOptionCheckbox({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="inline-flex min-h-9 cursor-pointer select-none items-center gap-2 text-app-ink sm:min-h-8">
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
        <input
          checked={checked}
          className="peer sr-only"
          onChange={(event) => onChange(event.target.checked)}
          type="checkbox"
        />
        <span
          aria-hidden="true"
          className="inline-flex size-4 items-center justify-center rounded border border-app-border bg-app-surface text-primary-foreground transition-colors peer-checked:border-primary peer-checked:bg-primary peer-focus-visible:outline-none peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-1 peer-focus-visible:ring-offset-background"
        >
          {checked ? <Icon icon={Tick02Icon} size={11} /> : null}
        </span>
      </span>
      <span>{label}</span>
    </label>
  );
}

function extractBlockedGardenPayload(
  candidate: unknown,
  fallbackMessage: string,
): WikiGardenBlockedResponse | null {
  if (!candidate || typeof candidate !== "object") return null;
  const obj = candidate as Partial<WikiGardenBlockedResponse>;
  if (obj.blocked === true && Array.isArray(obj.findings)) {
    return {
      blocked: true,
      code: typeof obj.code === "string" ? obj.code : "SECRET_SCAN_BLOCKED",
      message: typeof obj.message === "string" ? obj.message : fallbackMessage,
      findings: obj.findings,
    };
  }
  return null;
}

/**
 * Calls TeamHub's authoritative Knowledge Garden secret-scanner and sanitizer.
 * Returns `{ blocked: true }` cleanly on HTTP 422 so the UI hard-blocks export
 * and shows redacted finding locations without throwing a generic error.
 */
export async function requestWikiGardenExport(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  body: components["schemas"]["WikiGardenExportRequest"],
): Promise<WikiGardenExportOutcome> {
  try {
    const result = await client.api.POST(
      "/v0/tenants/{tenantId}/personal-wiki/garden-export",
      {
        params: { path: { tenantId } },
        body,
      },
    );
    if (result.response.status === 422) {
      const blocked = extractBlockedGardenPayload(
        result.error,
        "Export blocked: potential secrets were detected.",
      );
      if (blocked) return { blocked: true, response: blocked };
    }
    const page = result.data?.pages?.[0];
    if (!page) {
      throw new Error("Knowledge Garden export returned no matching page.");
    }
    return { blocked: false, page };
  } catch (error) {
    if (error instanceof TeamHubError && error.status === 422) {
      const blocked = extractBlockedGardenPayload(error.details, error.message);
      if (blocked) return { blocked: true, response: blocked };
    }
    throw error;
  }
}

function triggerMarkdownDownload(
  slug: string | null | undefined,
  markdown: string | null | undefined,
): void {
  const safeSlug =
    (typeof slug === "string" ? slug : "")
      .replace(/[^a-z0-9-]/giu, "-")
      .replace(/^-+|-+$/gu, "") || "wiki-page";
  const blob = new Blob([typeof markdown === "string" ? markdown : ""], {
    type: "text/markdown;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${safeSlug}.md`;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Secret-scanned & sanitized public Knowledge Garden export dialog with live
 * before/after Markdown diff preview and fail-closed hard block on findings.
 */
export function WikiGardenExportDialog({
  documentId,
  tenantId,
  title,
  onClose,
}: {
  documentId: string;
  tenantId: string;
  title: string;
  onClose: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [linkFormat, setLinkFormat] =
    useState<WikiGardenLinkFormat>("markdown");
  const [includeFrontmatter, setIncludeFrontmatter] = useState(true);
  const [anonymizeContacts, setAnonymizeContacts] = useState(true);
  const [previewTab, setPreviewTab] = useState<PreviewTab>("diff");
  const [diffMode, setDiffMode] = useState<WikiDiffViewMode>("inline");
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const exportQuery = useQuery({
    queryFn: () =>
      requestWikiGardenExport(client, tenantId, {
        document_id: documentId,
        link_format: linkFormat,
        include_frontmatter: includeFrontmatter,
        anonymize_contacts: anonymizeContacts,
      }),
    queryKey: [
      "teamhub",
      tenantId,
      "wiki-garden-export",
      documentId,
      linkFormat,
      includeFrontmatter,
      anonymizeContacts,
    ],
    retry: false,
    staleTime: 0,
  });

  const outcome = exportQuery.data;
  const safePage = outcome && !outcome.blocked ? outcome.page : null;
  const blockedResponse = outcome && outcome.blocked ? outcome.response : null;
  const redactions = Array.isArray(safePage?.redactions)
    ? safePage.redactions
    : [];
  const findings = Array.isArray(blockedResponse?.findings)
    ? blockedResponse.findings
    : [];
  const totalRedactions = redactions.reduce(
    (sum, item) => sum + (Number.isFinite(item?.count) ? item.count : 0),
    0,
  );

  const sanitizedMarkdown =
    typeof safePage?.sanitized_markdown === "string"
      ? safePage.sanitized_markdown
      : "";
  const originalMarkdown =
    typeof safePage?.original_markdown === "string"
      ? safePage.original_markdown
      : "";

  const handleCopy = async () => {
    if (!safePage) return;
    window.clearTimeout(copyTimerRef.current);
    try {
      await navigator.clipboard.writeText(sanitizedMarkdown);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    copyTimerRef.current = window.setTimeout(
      () => setCopyState("idle"),
      COPY_FEEDBACK_MS,
    );
  };

  const handleDownload = () => {
    if (!safePage) return;
    triggerMarkdownDownload(safePage.slug, sanitizedMarkdown);
  };

  return (
    <ModalDialog
      closeOnBackdrop
      description={
        <span>
          {title} &middot; {t(m.gardenExportDescription)}
        </span>
      }
      footer={
        <div
          className={
            safePage
              ? "grid w-full grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center sm:justify-between"
              : "flex w-full flex-wrap items-center justify-between gap-2"
          }
        >
          <Button
            className="w-full sm:w-auto"
            data-voice-close
            onClick={onClose}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.close)}
          </Button>
          <div className="contents sm:flex sm:flex-wrap sm:items-center sm:gap-2">
            <Button
              className="w-full sm:w-auto"
              disabled={exportQuery.isFetching}
              onClick={() => void exportQuery.refetch()}
              size="compact"
              tone="ghost"
            >
              <Icon icon={RefreshIcon} size={14} />
              <span>{t(m.gardenRetryScan)}</span>
            </Button>
            {safePage ? (
              <>
                <Button
                  className="w-full sm:w-auto"
                  data-voice-risk="never"
                  onClick={() => void handleCopy()}
                  size="compact"
                  tone="secondary"
                >
                  <Icon
                    icon={
                      copyState === "copied"
                        ? CheckmarkCircle02Icon
                        : Copy01Icon
                    }
                    size={14}
                  />
                  <span className="truncate">
                    {copyState === "copied"
                      ? t(m.gardenCopied)
                      : copyState === "failed"
                        ? t(m.gardenCopyFailed)
                        : t(m.gardenCopySanitized)}
                  </span>
                </Button>
                <Button
                  className="w-full sm:w-auto"
                  data-voice-risk="never"
                  onClick={handleDownload}
                  size="compact"
                  tone="primary"
                >
                  <Icon icon={Download04Icon} size={14} />
                  <span className="truncate">
                    {t(m.gardenDownloadSanitized)}
                  </span>
                </Button>
              </>
            ) : null}
          </div>
        </div>
      }
      onClose={onClose}
      size="xl"
      title={t(m.gardenExportTitle)}
    >
      <div className="flex max-h-[76vh] min-h-[20rem] flex-col gap-3 overflow-y-auto sm:max-h-[72vh] sm:overflow-hidden">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border border-app-border bg-app-surface-soft px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-app-muted">
              {t(m.gardenLinkFormatLabel)}
            </span>
            <div className="inline-flex rounded-lg border border-app-border bg-app-surface p-0.5">
              <button
                aria-pressed={linkFormat === "markdown"}
                className={
                  linkFormat === "markdown"
                    ? "inline-flex min-h-9 items-center rounded-md bg-app-surface-soft px-2.5 py-1 font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                    : "inline-flex min-h-9 items-center rounded-md px-2.5 py-1 text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                }
                onClick={() => setLinkFormat("markdown")}
                type="button"
              >
                {t(m.gardenLinkFormatMarkdown)}
              </button>
              <button
                aria-pressed={linkFormat === "obsidian"}
                className={
                  linkFormat === "obsidian"
                    ? "inline-flex min-h-9 items-center rounded-md bg-app-surface-soft px-2.5 py-1 font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                    : "inline-flex min-h-9 items-center rounded-md px-2.5 py-1 text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                }
                onClick={() => setLinkFormat("obsidian")}
                type="button"
              >
                {t(m.gardenLinkFormatObsidian)}
              </button>
            </div>
          </div>

          <GardenOptionCheckbox
            checked={includeFrontmatter}
            label={t(m.gardenIncludeFrontmatter)}
            onChange={setIncludeFrontmatter}
          />

          <GardenOptionCheckbox
            checked={anonymizeContacts}
            label={t(m.gardenAnonymizeContacts)}
            onChange={setAnonymizeContacts}
          />
        </div>

        {exportQuery.isPending ? (
          <div className="flex flex-1 items-center justify-center gap-2 py-12 text-sm text-app-muted">
            <Spinner />
            <span>{t(m.gardenScanning)}</span>
          </div>
        ) : exportQuery.isError ? (
          <div
            className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-4 text-sm text-[var(--app-status-danger-text)]"
            role="alert"
          >
            {t(m.gardenScanFailed)}
          </div>
        ) : blockedResponse ? (
          <div
            className="flex flex-1 flex-col gap-3 overflow-y-auto rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-4 text-[var(--app-status-danger-text)]"
            role="alert"
          >
            <div className="flex items-start gap-2.5">
              <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={18} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-semibold">
                    {t(m.gardenBlockedTitle)}
                  </p>
                  <span className="rounded-full border border-current/30 px-2 py-0.5 text-[11px] font-medium">
                    {t(m.gardenFindingCount, {
                      count: findings.length,
                    })}
                  </span>
                </div>
                <p className="mt-1 text-xs opacity-90">
                  {t(m.gardenBlockedSummary)}
                </p>
              </div>
            </div>
            <ul className="space-y-1.5 text-xs">
              {findings.map((finding) => {
                const sevMsg = severityMessage(finding.severity ?? "");
                const ruleMsg = secretRuleMessage(finding.rule ?? "");
                const sevLabel = sevMsg ? t(sevMsg) : finding.severity;
                const ruleLabel = ruleMsg ? t(ruleMsg) : finding.rule;
                return (
                  <li
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-current/20 bg-app-surface/70 px-3 py-2 text-app-ink"
                    data-rule={finding.rule}
                    key={`${finding.file}:${finding.line}:${finding.column}:${finding.rule}`}
                  >
                    <span className="font-mono font-medium [overflow-wrap:anywhere]">
                      {formatMaskedLocation(finding.masked_location ?? "", t)}
                    </span>
                    <span
                      className="rounded bg-[var(--app-status-danger-border)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--app-status-danger-text)]"
                      title={finding.rule}
                    >
                      {sevLabel} &middot; {ruleLabel}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : safePage ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-2.5 py-0.5 font-medium text-[var(--app-status-success-text)]">
                  <Icon icon={CheckmarkCircle02Icon} size={13} />
                  <span>{t(m.gardenSafeBadge)}</span>
                </span>
                <span className="text-app-muted">
                  {totalRedactions > 0
                    ? t(m.gardenRedactionCount, { count: totalRedactions })
                    : t(m.gardenNoRedactions)}
                </span>
              </div>

              <div className="inline-flex rounded-lg border border-app-border bg-app-surface p-0.5 text-xs">
                <button
                  aria-pressed={previewTab === "diff"}
                  className={
                    previewTab === "diff"
                      ? "inline-flex min-h-9 items-center rounded-md bg-app-surface-soft px-3 py-1 font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                      : "inline-flex min-h-9 items-center rounded-md px-3 py-1 text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                  }
                  onClick={() => setPreviewTab("diff")}
                  type="button"
                >
                  {t(m.gardenTabDiff)}
                </button>
                <button
                  aria-pressed={previewTab === "markdown"}
                  className={
                    previewTab === "markdown"
                      ? "inline-flex min-h-9 items-center rounded-md bg-app-surface-soft px-3 py-1 font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                      : "inline-flex min-h-9 items-center rounded-md px-3 py-1 text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                  }
                  onClick={() => setPreviewTab("markdown")}
                  type="button"
                >
                  {t(m.gardenTabMarkdown)}
                </button>
              </div>
            </div>

            {redactions.length > 0 ? (
              <div
                className="flex flex-nowrap gap-1.5 overflow-x-auto pb-1 sm:flex-wrap sm:overflow-visible sm:pb-0"
                data-testid="garden-redaction-pills"
              >
                {redactions.map((item) => {
                  const kindMsg = redactionKindMessage(item.kind);
                  const label = kindMsg ? t(kindMsg) : item.description;
                  return (
                    <span
                      className="shrink-0 whitespace-nowrap rounded-md border border-app-border bg-app-surface-soft px-2 py-1 text-[11px] text-app-muted"
                      key={item.kind}
                      title={label}
                    >
                      {label} ({item.count})
                    </span>
                  );
                })}
              </div>
            ) : null}

            <div className="min-h-[16rem] flex-1 overflow-y-auto sm:min-h-0">
              {previewTab === "diff" ? (
                <WikiMarkdownDiffView
                  after={sanitizedMarkdown}
                  baseLabel={t(m.gardenBeforeLabel)}
                  before={originalMarkdown}
                  mode={diffMode}
                  onModeChange={setDiffMode}
                  targetLabel={t(m.gardenAfterLabel)}
                />
              ) : (
                <pre className="max-h-[45vh] overflow-auto rounded-lg border border-app-border bg-app-surface-soft p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-app-ink">
                  {sanitizedMarkdown}
                </pre>
              )}
            </div>

            <p className="text-[11px] text-app-muted">
              {t(m.gardenConfirmHint)}
            </p>
          </>
        ) : null}
      </div>
    </ModalDialog>
  );
}
