import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  CloudUploadIcon,
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  LinkSquare02Icon,
  PencilEdit01Icon,
  RefreshIcon,
  Shield01Icon,
  SparklesIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Middleware } from "openapi-fetch";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useInRouterContext, useNavigate } from "react-router";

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
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import { WikiMarkdownDiffView, type WikiDiffViewMode } from "./wiki-diff-view";
import { wikiLivingMessages as m } from "./wiki-living.messages";
import { wikiDocumentPath } from "./wiki-routes";

export type WikiGardenLinkFormat = components["schemas"]["WikiSyncLinkFormat"];
export type WikiGardenExportPage =
  components["schemas"]["WikiGardenExportPage"];
export type WikiGardenBlockedResponse =
  components["schemas"]["WikiGardenBlockedResponse"];
export type WikiGardenPublishApprovalItem =
  components["schemas"]["WikiGardenPublishApprovalItem"];
export type WikiGardenSnapshotSummary =
  components["schemas"]["WikiGardenSnapshotSummary"];
export type WikiGardenExportOutcome =
  | { readonly blocked: false; readonly page: WikiGardenExportPage }
  | { readonly blocked: true; readonly response: WikiGardenBlockedResponse };
export type WikiGardenCreateSnapshotOutcome =
  | { readonly blocked: false; readonly snapshot: WikiGardenSnapshotSummary }
  | { readonly blocked: true; readonly response: WikiGardenBlockedResponse };
export type WikiGardenHostedPublishOutcome =
  | {
      readonly blocked: false;
      readonly garden: components["schemas"]["PublishCompanionGardenResponse"];
    }
  | { readonly blocked: true; readonly response: WikiGardenBlockedResponse };

export type WikiGardenDialogSection = "preview" | "allowlist" | "snapshots";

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
    case "unpublished_links":
      return m.gardenRedactionUnpublishedLinks;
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

function normalizeFindingFileKey(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^\/+/u, "")
    .replace(/\.md$/iu, "")
    .toLowerCase();
}

function GardenOptionCheckbox({
  checked,
  disabled = false,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <label
      className={
        disabled
          ? "inline-flex min-h-11 cursor-not-allowed select-none items-center gap-2 text-app-muted opacity-70 sm:min-h-9"
          : "inline-flex min-h-11 cursor-pointer select-none items-center gap-2 text-app-ink sm:min-h-9"
      }
    >
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
        <input
          checked={checked}
          className="peer sr-only"
          disabled={disabled}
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
  const hasBlockedFlag = obj.blocked === true;
  const hasSecretBlockedCode =
    obj.code === "SECRET_SCAN_BLOCKED" ||
    obj.code === "GARDEN_SECRET_SCAN_BLOCKED" ||
    obj.code === "COMPANION_SECRET_SCAN_BLOCKED";
  if ((hasBlockedFlag || hasSecretBlockedCode) && Array.isArray(obj.findings)) {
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
 * Calls TeamHub's authoritative Public Garden secret-scanner and sanitizer.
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
      throw new Error("Public Garden export returned no matching page.");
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

export async function fetchWikiGardenPublishApprovals(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
): Promise<readonly WikiGardenPublishApprovalItem[]> {
  const result = await client.api.GET(
    "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
    {
      params: { path: { tenantId } },
    },
  );
  return Array.isArray(result.data?.items) ? result.data.items : [];
}

export async function updateWikiGardenPublishApprovals(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  updates: components["schemas"]["PutWikiGardenPublishApprovalsRequest"]["updates"],
): Promise<readonly WikiGardenPublishApprovalItem[]> {
  const result = await client.api.PUT(
    "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
    {
      params: { path: { tenantId } },
      body: { updates },
    },
  );
  return Array.isArray(result.data?.items) ? result.data.items : [];
}

export async function fetchWikiGardenSnapshots(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
): Promise<readonly WikiGardenSnapshotSummary[]> {
  const result = await client.api.GET(
    "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
    {
      params: { path: { tenantId } },
    },
  );
  return Array.isArray(result.data?.items) ? result.data.items : [];
}

export async function createWikiGardenSnapshot(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  body: components["schemas"]["CreateWikiGardenSnapshotRequest"],
): Promise<WikiGardenCreateSnapshotOutcome> {
  try {
    const result = await client.api.POST(
      "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
      {
        params: { path: { tenantId } },
        body,
      },
    );
    if (result.response.status === 422) {
      const blocked = extractBlockedGardenPayload(
        result.error,
        "Snapshot blocked: potential secrets were detected.",
      );
      if (blocked) return { blocked: true, response: blocked };
    }
    if (!result.data) {
      throw new Error("Public Garden snapshot creation returned no payload.");
    }
    return { blocked: false, snapshot: result.data };
  } catch (error) {
    if (error instanceof TeamHubError && error.status === 422) {
      const blocked = extractBlockedGardenPayload(error.details, error.message);
      if (blocked) return { blocked: true, response: blocked };
    }
    throw error;
  }
}

export async function revokeWikiGardenSnapshot(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  snapshotId: string,
): Promise<void> {
  await client.api.DELETE(
    "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots/{snapshotId}",
    {
      params: { path: { tenantId, snapshotId } },
    },
  );
}

export async function publishWikiGardenToCompanion(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  body: components["schemas"]["PublishCompanionGardenRequest"],
): Promise<WikiGardenHostedPublishOutcome> {
  let captured: WikiGardenBlockedResponse | null = null;
  const captureBlocked: Middleware = {
    async onResponse({ response }) {
      if (response.status === 422) {
        try {
          captured = extractBlockedGardenPayload(
            await response.clone().json(),
            "Publish blocked: potential secrets were detected.",
          );
        } catch {
          captured = null;
        }
      }
      return undefined;
    },
  };
  try {
    const result = await client.api.POST(
      "/v0/tenants/{tenantId}/companion/gardens/publish",
      {
        body,
        middleware: [captureBlocked],
        params: { path: { tenantId } },
      },
    );
    if (result.response.status === 422) {
      const blocked =
        captured ??
        extractBlockedGardenPayload(
          result.error,
          "Publish blocked: potential secrets were detected.",
        );
      if (blocked) return { blocked: true, response: blocked };
    }
    if (!result.data) {
      throw new Error("Hosted Public Garden publish returned no payload.");
    }
    return { blocked: false, garden: result.data };
  } catch (error) {
    if (captured) return { blocked: true, response: captured };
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

function buildAbsoluteShareUrl(sharePath: string | undefined): string {
  if (!sharePath) return "";
  if (typeof window === "undefined" || !window.location?.origin) {
    return sharePath;
  }
  return `${window.location.origin}${sharePath}`;
}

function SpaWikiLink({
  children,
  className,
  onBeforeNavigate,
  to,
}: {
  children: ReactNode;
  className: string;
  onBeforeNavigate?: () => void;
  to: string;
}) {
  const navigate = useNavigate();
  return (
    <a
      className={className}
      href={to}
      onClick={(event) => {
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        event.preventDefault();
        onBeforeNavigate?.();
        void navigate(to);
      }}
    >
      {children}
    </a>
  );
}

function RouterAwareWikiLink({
  children,
  className,
  onBeforeNavigate,
  to,
}: {
  children: ReactNode;
  className: string;
  onBeforeNavigate?: () => void;
  to: string;
}) {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return (
      <a className={className} href={to}>
        {children}
      </a>
    );
  }
  return (
    <SpaWikiLink
      className={className}
      onBeforeNavigate={onBeforeNavigate}
      to={to}
    >
      {children}
    </SpaWikiLink>
  );
}

function GardenBlockedAlertCard({
  blockedResponse,
  fallbackDocumentId,
  fileToDocumentId,
  onNavigateToDocument,
  tenantId,
}: {
  blockedResponse: WikiGardenBlockedResponse;
  fallbackDocumentId?: string;
  fileToDocumentId: ReadonlyMap<string, string>;
  onNavigateToDocument?: () => void;
  tenantId: string;
}) {
  const t = useT();
  const findings = Array.isArray(blockedResponse.findings)
    ? blockedResponse.findings
    : [];

  return (
    <div
      className="flex flex-1 flex-col gap-3 overflow-y-auto rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-4 text-[var(--app-status-danger-text)]"
      role="alert"
    >
      <div className="flex items-start gap-2.5">
        <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={18} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold">{t(m.gardenBlockedTitle)}</p>
            <span className="rounded-full border border-current/30 px-2 py-0.5 text-[11px] font-medium">
              {t(m.gardenFindingCount, {
                count: findings.length,
              })}
            </span>
          </div>
          <p className="mt-1 text-xs opacity-90">{t(m.gardenBlockedSummary)}</p>
        </div>
      </div>
      <ul className="space-y-1.5 text-xs">
        {findings.map((finding) => {
          const sevMsg = severityMessage(finding.severity ?? "");
          const ruleMsg = secretRuleMessage(finding.rule ?? "");
          const sevLabel = sevMsg ? t(sevMsg) : finding.severity;
          const ruleLabel = ruleMsg ? t(ruleMsg) : finding.rule;
          const matchedDocId =
            fileToDocumentId.get(normalizeFindingFileKey(finding.file)) ??
            fallbackDocumentId;
          return (
            <li
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-current/20 bg-app-surface/70 px-3 py-2 text-app-ink"
              data-rule={finding.rule}
              key={`${finding.file}:${finding.line}:${finding.column}:${finding.rule}`}
            >
              <span className="font-mono font-medium [overflow-wrap:anywhere]">
                {formatMaskedLocation(finding.masked_location ?? "", t)}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="rounded bg-[var(--app-status-danger-border)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--app-status-danger-text)]"
                  title={finding.rule}
                >
                  {sevLabel} &middot; {ruleLabel}
                </span>
                {matchedDocId ? (
                  <RouterAwareWikiLink
                    className="inline-flex min-h-11 items-center gap-1 rounded border border-app-border bg-app-surface px-2.5 py-1 text-[11px] font-medium text-app-ink hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                    onBeforeNavigate={onNavigateToDocument}
                    to={wikiDocumentPath(tenantId, matchedDocId)}
                  >
                    <Icon icon={PencilEdit01Icon} size={11} />
                    <span>{t(m.gardenBlockedEditPage)}</span>
                  </RouterAwareWikiLink>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Secret-scanned & sanitized Public Garden dialog covering single-page
 * before/after diff export, explicit fail-closed publish allowlist management,
 * and immutable Public Garden snapshot creation and revocation.
 */
export function WikiGardenExportDialog({
  documentId,
  initialSection,
  tenantId,
  title,
  onClose,
}: {
  documentId?: string;
  initialSection?: WikiGardenDialogSection;
  tenantId: string;
  title?: string;
  onClose: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const hasDocumentPreview = Boolean(documentId);
  const resolvedInitialSection: WikiGardenDialogSection =
    initialSection && (initialSection !== "preview" || hasDocumentPreview)
      ? initialSection
      : hasDocumentPreview
        ? "preview"
        : "allowlist";

  const [section, setSection] = useState<WikiGardenDialogSection>(
    resolvedInitialSection,
  );
  const sectionTabRefs = useRef(
    new Map<WikiGardenDialogSection, HTMLButtonElement>(),
  );
  const [linkFormat, setLinkFormat] =
    useState<WikiGardenLinkFormat>("markdown");
  const [includeFrontmatter, setIncludeFrontmatter] = useState(true);
  const [anonymizeContacts, setAnonymizeContacts] = useState(true);
  const [previewTab, setPreviewTab] = useState<PreviewTab>("diff");
  const [diffMode, setDiffMode] = useState<WikiDiffViewMode>("inline");
  const [copyState, setCopyState] = useState<CopyState>("idle");

  // Snapshot creation state (guide is strictly opt-in / false by default).
  const [snapshotTitle, setSnapshotTitle] = useState("");
  const [snapshotDescription, setSnapshotDescription] = useState("");
  const [snapshotGuideEnabled, setSnapshotGuideEnabled] = useState(false);
  const [createdSnapshot, setCreatedSnapshot] =
    useState<WikiGardenSnapshotSummary | null>(null);
  const [publishedHostedGarden, setPublishedHostedGarden] = useState<
    components["schemas"]["PublishCompanionGardenResponse"] | null
  >(null);
  const [hostedPublishError, setHostedPublishError] = useState<string | null>(
    null,
  );
  const [hostedCopyState, setHostedCopyState] = useState<CopyState>("idle");
  const [snapshotBlocked, setSnapshotBlocked] =
    useState<WikiGardenBlockedResponse | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [snapshotCopyState, setSnapshotCopyState] = useState<CopyState>("idle");
  const [allowlistError, setAllowlistError] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const copyTimerRef = useRef<number | undefined>(undefined);
  const snapshotCopyTimerRef = useRef<number | undefined>(undefined);
  const hostedCopyTimerRef = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      window.clearTimeout(copyTimerRef.current);
      window.clearTimeout(snapshotCopyTimerRef.current);
      window.clearTimeout(hostedCopyTimerRef.current);
    },
    [],
  );

  const approvalsQueryKey = useMemo(
    () => ["teamhub", tenantId, "wiki-garden-publish-approvals"] as const,
    [tenantId],
  );
  const snapshotsQueryKey = useMemo(
    () => ["teamhub", tenantId, "wiki-garden-snapshots"] as const,
    [tenantId],
  );

  const exportQuery = useQuery({
    enabled: Boolean(documentId) && section === "preview",
    queryFn: () =>
      requestWikiGardenExport(client, tenantId, {
        document_id: documentId,
        link_format: linkFormat,
        include_frontmatter: includeFrontmatter,
        anonymize_contacts: anonymizeContacts,
        only_published: false,
      }),
    queryKey: [
      "teamhub",
      tenantId,
      "wiki-garden-export",
      documentId ?? "",
      linkFormat,
      includeFrontmatter,
      anonymizeContacts,
    ],
    retry: false,
    staleTime: 0,
  });

  const approvalsQuery = useQuery({
    enabled: section === "allowlist" || section === "snapshots",
    queryFn: () => fetchWikiGardenPublishApprovals(client, tenantId),
    queryKey: approvalsQueryKey,
    retry: false,
    staleTime: 0,
  });

  const snapshotsQuery = useQuery({
    enabled: section === "snapshots",
    queryFn: () => fetchWikiGardenSnapshots(client, tenantId),
    queryKey: snapshotsQueryKey,
    retry: false,
    staleTime: 0,
  });

  const approvalMutation = useMutation({
    mutationFn: ({
      pageKey,
      publishApproved,
    }: {
      pageKey: string;
      publishApproved: boolean;
    }) =>
      updateWikiGardenPublishApprovals(client, tenantId, [
        { page_key: pageKey, publish_approved: publishApproved },
      ]),
    onError: () => {
      setAllowlistError(t(m.gardenAllowlistSaveFailed));
    },
    onSuccess: (updatedItems) => {
      setAllowlistError(null);
      queryClient.setQueryData(approvalsQueryKey, updatedItems);
      void queryClient.invalidateQueries({
        queryKey: ["teamhub", tenantId, "wiki-garden-export"],
      });
    },
  });

  const createSnapshotMutation = useMutation({
    mutationFn: () =>
      createWikiGardenSnapshot(client, tenantId, {
        title: snapshotTitle.trim() || undefined,
        description: snapshotDescription.trim() || undefined,
        guide_enabled: snapshotGuideEnabled,
        link_format: linkFormat,
        anonymize_contacts: anonymizeContacts,
      }),
    onError: () => {
      setSnapshotBlocked(null);
      setSnapshotError(t(m.gardenSnapshotPublishFailed));
    },
    onSuccess: (outcome) => {
      setSnapshotError(null);
      if (outcome.blocked) {
        setCreatedSnapshot(null);
        setSnapshotBlocked(outcome.response);
        return;
      }
      setSnapshotBlocked(null);
      setCreatedSnapshot(outcome.snapshot);
      setSnapshotTitle("");
      setSnapshotDescription("");
      void queryClient.invalidateQueries({ queryKey: snapshotsQueryKey });
    },
  });

  const publishHostedMutation = useMutation({
    mutationFn: () =>
      publishWikiGardenToCompanion(client, tenantId, {
        description: snapshotDescription.trim() || undefined,
        local_only: false,
        title: snapshotTitle.trim() || undefined,
      }),
    onError: (error) => {
      setSnapshotBlocked(null);
      setPublishedHostedGarden(null);
      setHostedPublishError(
        error instanceof TeamHubError && error.message
          ? error.message
          : t(m.gardenCompanionPublishFailed),
      );
    },
    onSuccess: (outcome) => {
      setHostedPublishError(null);
      if (outcome.blocked) {
        setPublishedHostedGarden(null);
        setSnapshotBlocked(outcome.response);
        return;
      }
      setSnapshotBlocked(null);
      setPublishedHostedGarden(outcome.garden);
      void queryClient.invalidateQueries({
        queryKey: ["teamhub", tenantId, "companion"],
      });
    },
  });

  const revokeSnapshotMutation = useMutation({
    mutationFn: (snapshotId: string) =>
      revokeWikiGardenSnapshot(client, tenantId, snapshotId),
    onMutate: (snapshotId) => {
      setRevokeError(null);
      setRevokingId(snapshotId);
    },
    onError: () => {
      setRevokeError(t(m.gardenSnapshotRevokeFailed));
    },
    onSettled: () => {
      setRevokingId(null);
    },
    onSuccess: (_data, snapshotId) => {
      setRevokeError(null);
      setConfirmRevokeId((current) =>
        current === snapshotId ? null : current,
      );
      if (createdSnapshot?.id === snapshotId) {
        setCreatedSnapshot(null);
      }
      void queryClient.invalidateQueries({ queryKey: snapshotsQueryKey });
    },
  });

  const outcome = exportQuery.data;
  const safePage = outcome && !outcome.blocked ? outcome.page : null;
  const blockedResponse = outcome && outcome.blocked ? outcome.response : null;
  const redactions = Array.isArray(safePage?.redactions)
    ? safePage.redactions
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

  const approvals = useMemo(
    () => (Array.isArray(approvalsQuery.data) ? approvalsQuery.data : []),
    [approvalsQuery.data],
  );
  const eligibleApprovals = useMemo(
    () => approvals.filter((item) => item?.eligible === true),
    [approvals],
  );
  const privateApprovals = useMemo(
    () => approvals.filter((item) => item?.eligible === false),
    [approvals],
  );
  const allowlistedItems = useMemo(
    () =>
      eligibleApprovals.filter(
        (item) =>
          item.allowlisted === true ||
          item.publish_approved === true ||
          item.frontmatter_publish === true,
      ),
    [eligibleApprovals],
  );

  const fileToDocumentId = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of approvals) {
      if (item?.page_key && item?.document_id) {
        map.set(normalizeFindingFileKey(item.page_key), item.document_id);
      }
    }
    return map;
  }, [approvals]);

  const snapshots = useMemo(
    () => (Array.isArray(snapshotsQuery.data) ? snapshotsQuery.data : []),
    [snapshotsQuery.data],
  );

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

  const handleCopySnapshotLink = async (sharePath: string | undefined) => {
    const url = buildAbsoluteShareUrl(sharePath);
    if (!url) return;
    window.clearTimeout(snapshotCopyTimerRef.current);
    try {
      await navigator.clipboard.writeText(url);
      setSnapshotCopyState("copied");
    } catch {
      setSnapshotCopyState("failed");
    }
    snapshotCopyTimerRef.current = window.setTimeout(
      () => setSnapshotCopyState("idle"),
      COPY_FEEDBACK_MS,
    );
  };

  const handleCopyHostedLink = async (publicUrl: string | undefined) => {
    if (!publicUrl) return;
    window.clearTimeout(hostedCopyTimerRef.current);
    try {
      await navigator.clipboard.writeText(publicUrl);
      setHostedCopyState("copied");
    } catch {
      setHostedCopyState("failed");
    }
    hostedCopyTimerRef.current = window.setTimeout(
      () => setHostedCopyState("idle"),
      COPY_FEEDBACK_MS,
    );
  };

  const handleDownload = () => {
    if (!safePage) return;
    triggerMarkdownDownload(safePage.slug, sanitizedMarkdown);
  };

  const sectionTabs: readonly {
    readonly id: WikiGardenDialogSection;
    readonly label: string;
  }[] = hasDocumentPreview
    ? [
        { id: "preview", label: t(m.gardenSectionPreview) },
        { id: "allowlist", label: t(m.gardenSectionAllowlist) },
        { id: "snapshots", label: t(m.gardenSectionSnapshots) },
      ]
    : [
        { id: "allowlist", label: t(m.gardenSectionAllowlist) },
        { id: "snapshots", label: t(m.gardenSectionSnapshots) },
      ];

  function handleSectionTabKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % sectionTabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + sectionTabs.length) % sectionTabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = sectionTabs.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = sectionTabs[nextIndex];
    if (!next) return;
    setSection(next.id);
    sectionTabRefs.current.get(next.id)?.focus();
  }

  return (
    <ModalDialog
      closeOnBackdrop
      description={
        <span>
          {title ? (
            <>
              {title} &middot; {t(m.gardenExportDescription)}
            </>
          ) : (
            t(m.gardenExportDescription)
          )}
        </span>
      }
      footer={
        <div
          className={
            section === "preview" && safePage
              ? "grid w-full grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center sm:justify-between"
              : "flex w-full flex-wrap items-center justify-between gap-2"
          }
        >
          <Button
            className="h-auto min-h-11 w-full sm:min-h-8 sm:w-auto"
            data-voice-close
            onClick={onClose}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.close)}
          </Button>

          {section === "preview" ? (
            <div className="contents sm:flex sm:flex-wrap sm:items-center sm:gap-2">
              <Button
                className="h-auto min-h-11 w-full sm:min-h-8 sm:w-auto"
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
                    className="h-auto min-h-11 w-full sm:min-h-8 sm:w-auto"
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
                    className="h-auto min-h-11 w-full sm:min-h-8 sm:w-auto"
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
          ) : section === "allowlist" && allowlistedItems.length > 0 ? (
            <Button
              className="h-auto min-h-11 sm:min-h-8"
              onClick={() => setSection("snapshots")}
              size="compact"
              tone="primary"
            >
              <Icon icon={Shield01Icon} size={14} />
              <span>{t(m.gardenAllowlistNextSnapshots)}</span>
            </Button>
          ) : null}
        </div>
      }
      onClose={onClose}
      size="xl"
      title={t(m.gardenExportTitle)}
    >
      <div className="flex max-h-[76vh] min-h-[20rem] flex-col gap-3 overflow-y-auto px-5 pt-1 pb-2 sm:max-h-[72vh] sm:overflow-hidden">
        <div
          aria-label={t(m.gardenExportTitle)}
          className="inline-flex w-fit max-w-full flex-wrap rounded-lg border border-app-border bg-app-surface-soft p-0.5 text-xs"
          role="tablist"
        >
          {sectionTabs.map((tab, index) => {
            const active = section === tab.id;
            return (
              <button
                aria-selected={active}
                className={
                  active
                    ? "inline-flex min-h-11 items-center rounded-md bg-app-surface px-3 py-1 font-medium text-app-ink shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                    : "inline-flex min-h-11 items-center rounded-md px-3 py-1 text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                }
                key={tab.id}
                onClick={() => setSection(tab.id)}
                onKeyDown={(event) => handleSectionTabKeyDown(event, index)}
                ref={(node) => {
                  if (node) sectionTabRefs.current.set(tab.id, node);
                  else sectionTabRefs.current.delete(tab.id);
                }}
                role="tab"
                tabIndex={active ? 0 : -1}
                type="button"
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {section === "preview" ? (
          <>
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
                        ? "inline-flex min-h-11 items-center rounded-md bg-app-surface-soft px-2.5 py-1 font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                        : "inline-flex min-h-11 items-center rounded-md px-2.5 py-1 text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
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
                        ? "inline-flex min-h-11 items-center rounded-md bg-app-surface-soft px-2.5 py-1 font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                        : "inline-flex min-h-11 items-center rounded-md px-2.5 py-1 text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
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
              <GardenBlockedAlertCard
                blockedResponse={blockedResponse}
                fallbackDocumentId={documentId}
                fileToDocumentId={fileToDocumentId}
                onNavigateToDocument={onClose}
                tenantId={tenantId}
              />
            ) : safePage ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1 rounded-full border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-2.5 py-0.5 font-medium text-[var(--app-status-success-text)]">
                      <Icon icon={CheckmarkCircle02Icon} size={13} />
                      <span>{t(m.gardenSafeBadge)}</span>
                    </span>
                    {safePage.allowlisted === true ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-app-border bg-app-surface-soft px-2.5 py-0.5 font-medium text-app-ink">
                        <Icon icon={Shield01Icon} size={12} />
                        <span>{t(m.gardenPageAllowlistedBadge)}</span>
                      </span>
                    ) : null}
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
                          ? "inline-flex min-h-11 items-center rounded-md bg-app-surface-soft px-3 py-1 font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                          : "inline-flex min-h-11 items-center rounded-md px-3 py-1 text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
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
                          ? "inline-flex min-h-11 items-center rounded-md bg-app-surface-soft px-3 py-1 font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                          : "inline-flex min-h-11 items-center rounded-md px-3 py-1 text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                      }
                      onClick={() => setPreviewTab("markdown")}
                      type="button"
                    >
                      {t(m.gardenTabMarkdown)}
                    </button>
                  </div>
                </div>

                {safePage.allowlisted === false ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-app-border bg-app-surface-soft px-3 py-2 text-xs text-app-muted">
                    <span>{t(m.gardenPageNotAllowlistedHint)}</span>
                    <button
                      className="font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => setSection("allowlist")}
                      type="button"
                    >
                      {t(m.gardenSectionAllowlist)}
                    </button>
                  </div>
                ) : null}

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
          </>
        ) : section === "allowlist" ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-app-border bg-app-surface-soft px-3 py-2.5 text-xs">
              <p className="text-app-body">{t(m.gardenAllowlistSummary)}</p>
              {!approvalsQuery.isPending && !approvalsQuery.isError ? (
                <span className="shrink-0 rounded-full border border-app-border bg-app-surface px-2.5 py-0.5 font-medium text-app-ink">
                  {t(m.gardenAllowlistCount, {
                    approved: allowlistedItems.length,
                    eligible: eligibleApprovals.length,
                  })}
                </span>
              ) : null}
            </div>

            {allowlistError ? (
              <p
                className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
                role="alert"
              >
                {allowlistError}
              </p>
            ) : null}

            {approvalsQuery.isPending ? (
              <div className="flex flex-1 items-center justify-center gap-2 py-12 text-sm text-app-muted">
                <Spinner />
                <span>{t(m.gardenAllowlistLoading)}</span>
              </div>
            ) : approvalsQuery.isError ? (
              <div
                className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-4 text-sm text-[var(--app-status-danger-text)]"
                role="alert"
              >
                {t(m.gardenAllowlistLoadFailed)}
              </div>
            ) : (
              <>
                <section aria-label={t(m.gardenAllowlistEligibleHeading)}>
                  <h3 className="mb-2 text-xs font-semibold text-app-ink">
                    {t(m.gardenAllowlistEligibleHeading)}
                  </h3>
                  {eligibleApprovals.length === 0 ? (
                    <p className="rounded-lg border border-app-border bg-app-surface-soft px-3 py-4 text-xs text-app-muted">
                      {t(m.gardenAllowlistNoEligible)}
                    </p>
                  ) : (
                    <ul className="space-y-1.5 text-xs">
                      {eligibleApprovals.map((item) => {
                        const checked = item.publish_approved === true;
                        const frontmatterOnly =
                          item.frontmatter_publish === true && !checked;
                        const isAllowlisted =
                          item.allowlisted === true ||
                          checked ||
                          item.frontmatter_publish === true;
                        return (
                          <li
                            className="flex flex-col gap-1.5 rounded-lg border border-app-border bg-app-surface px-3 py-2"
                            key={item.page_key}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 flex-1 items-center gap-2">
                                <GardenOptionCheckbox
                                  checked={checked || frontmatterOnly}
                                  disabled={
                                    approvalMutation.isPending ||
                                    frontmatterOnly
                                  }
                                  label={item.title || item.page_key}
                                  onChange={(next) => {
                                    if (frontmatterOnly) return;
                                    approvalMutation.mutate({
                                      pageKey: item.page_key,
                                      publishApproved: next,
                                    });
                                  }}
                                />
                                <span className="truncate rounded border border-app-border bg-app-surface-soft px-1.5 py-0.5 text-[11px] text-app-muted">
                                  {item.collection}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                {item.frontmatter_publish === true ? (
                                  <span className="rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-[11px] text-app-muted">
                                    {t(m.gardenAllowlistFrontmatterBadge)}
                                  </span>
                                ) : null}
                                {isAllowlisted ? (
                                  <span className="rounded-full border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-status-success-text)]">
                                    {t(m.gardenAllowlistApprovedBadge)}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            {frontmatterOnly ? (
                              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-app-border/60 pt-1.5 text-[11px] text-app-muted">
                                <span>
                                  {t(
                                    m.gardenAllowlistFrontmatterControlledHint,
                                  )}
                                </span>
                                {item.document_id ? (
                                  <RouterAwareWikiLink
                                    className="inline-flex min-h-11 items-center gap-1 rounded border border-app-border bg-app-surface-soft px-2.5 py-1 text-[11px] font-medium text-app-ink hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                                    onBeforeNavigate={onClose}
                                    to={wikiDocumentPath(
                                      tenantId,
                                      item.document_id,
                                    )}
                                  >
                                    <Icon icon={PencilEdit01Icon} size={11} />
                                    <span>{t(m.gardenAllowlistEditPage)}</span>
                                  </RouterAwareWikiLink>
                                ) : null}
                              </div>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>

                {privateApprovals.length > 0 ? (
                  <section
                    aria-label={t(m.gardenAllowlistPrivateHeading, {
                      count: privateApprovals.length,
                    })}
                    className="rounded-lg border border-app-border bg-app-surface-soft p-3"
                  >
                    <h3 className="text-xs font-semibold text-app-muted">
                      {t(m.gardenAllowlistPrivateHeading, {
                        count: privateApprovals.length,
                      })}
                    </h3>
                    <p className="mt-0.5 text-[11px] text-app-muted">
                      {t(m.gardenAllowlistPrivateHint)}
                    </p>
                    <ul className="mt-2 space-y-1 text-xs">
                      {privateApprovals.map((item) => (
                        <li
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-app-border/70 bg-app-surface/70 px-2.5 py-1.5 text-app-muted"
                          key={item.page_key}
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate font-medium">
                              {item.title || item.page_key}
                            </span>
                            <span className="rounded border border-app-border px-1.5 py-0.5 text-[10px]">
                              {item.collection}
                            </span>
                          </div>
                          <span className="text-[11px]">
                            {t(m.gardenAllowlistPrivateLocked)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}
              </>
            )}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
            {createdSnapshot ? (
              <div
                className="rounded-lg border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] p-3 text-xs text-[var(--app-status-success-text)]"
                role="status"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-semibold">
                    {t(m.gardenSnapshotCreatedTitle)}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      className="h-auto min-h-11 sm:min-h-8"
                      onClick={() =>
                        void handleCopySnapshotLink(createdSnapshot.share_path)
                      }
                      size="compact"
                      tone="secondary"
                    >
                      <Icon
                        icon={
                          snapshotCopyState === "copied"
                            ? CheckmarkCircle02Icon
                            : Copy01Icon
                        }
                        size={13}
                      />
                      <span>
                        {snapshotCopyState === "copied"
                          ? t(m.gardenSnapshotCopiedLink)
                          : snapshotCopyState === "failed"
                            ? t(m.gardenCopyFailed)
                            : t(m.gardenSnapshotCopyLink)}
                      </span>
                    </Button>
                    {createdSnapshot.share_path ? (
                      <a
                        className="inline-flex min-h-11 items-center gap-1 rounded-md border border-app-border bg-app-surface px-2.5 py-1 font-medium text-app-ink hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                        href={createdSnapshot.share_path}
                        rel="noopener noreferrer"
                        target="_blank"
                      >
                        <Icon icon={LinkSquare02Icon} size={13} />
                        <span>{t(m.gardenSnapshotOpenLink)}</span>
                      </a>
                    ) : null}
                  </div>
                </div>
                <p className="mt-1 opacity-90">
                  {t(m.gardenSnapshotCreatedHint)}
                </p>
                {createdSnapshot.share_path ? (
                  <code className="mt-2 block overflow-x-auto rounded border border-current/20 bg-app-surface px-2.5 py-1.5 font-mono text-[11px] text-app-ink">
                    {buildAbsoluteShareUrl(createdSnapshot.share_path)}
                  </code>
                ) : null}
              </div>
            ) : null}

            {publishedHostedGarden ? (
              <div
                className="rounded-lg border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] p-3 text-xs text-[var(--app-status-success-text)]"
                data-testid="garden-companion-published-banner"
                role="status"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-semibold">
                    {t(m.gardenCompanionPublishedTitle)}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      className="h-auto min-h-11 sm:min-h-8"
                      onClick={() =>
                        void handleCopyHostedLink(
                          publishedHostedGarden.public_url,
                        )
                      }
                      size="compact"
                      tone="secondary"
                    >
                      <Icon
                        icon={
                          hostedCopyState === "copied"
                            ? CheckmarkCircle02Icon
                            : Copy01Icon
                        }
                        size={13}
                      />
                      <span>
                        {hostedCopyState === "copied"
                          ? t(m.gardenCompanionCopiedLink)
                          : hostedCopyState === "failed"
                            ? t(m.gardenCopyFailed)
                            : t(m.gardenCompanionCopyLink)}
                      </span>
                    </Button>
                    {publishedHostedGarden.public_url ? (
                      <a
                        className="inline-flex min-h-11 items-center gap-1 rounded-md border border-app-border bg-app-surface px-2.5 py-1 font-medium text-app-ink hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                        href={publishedHostedGarden.public_url}
                        rel="noopener noreferrer"
                        target="_blank"
                      >
                        <Icon icon={LinkSquare02Icon} size={13} />
                        <span>{t(m.gardenCompanionOpenLink)}</span>
                      </a>
                    ) : null}
                  </div>
                </div>
                <p className="mt-1 opacity-90">
                  {t(m.gardenCompanionPublishedHint)}
                </p>
                {publishedHostedGarden.public_url ? (
                  <code className="mt-2 block overflow-x-auto rounded border border-current/20 bg-app-surface px-2.5 py-1.5 font-mono text-[11px] text-app-ink">
                    {publishedHostedGarden.public_url}
                  </code>
                ) : null}
                <div className="mt-2">
                  <RouterAwareWikiLink
                    className="font-medium underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onBeforeNavigate={onClose}
                    to={`/t/${encodeURIComponent(tenantId)}/settings/companion`}
                  >
                    {t(m.gardenCompanionManageLink)}
                  </RouterAwareWikiLink>
                </div>
              </div>
            ) : null}

            {hostedPublishError ? (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
                role="alert"
              >
                <span>{hostedPublishError}</span>
                <RouterAwareWikiLink
                  className="font-medium underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onBeforeNavigate={onClose}
                  to={`/t/${encodeURIComponent(tenantId)}/settings/companion`}
                >
                  {t(m.gardenCompanionManageLink)}
                </RouterAwareWikiLink>
              </div>
            ) : null}

            {snapshotBlocked ? (
              <GardenBlockedAlertCard
                blockedResponse={snapshotBlocked}
                fileToDocumentId={fileToDocumentId}
                onNavigateToDocument={onClose}
                tenantId={tenantId}
              />
            ) : null}

            {snapshotError ? (
              <p
                className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
                role="alert"
              >
                {snapshotError}
              </p>
            ) : null}

            <section className="rounded-lg border border-app-border bg-app-surface-soft p-3 text-xs">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-semibold text-app-ink">
                  {t(m.gardenSnapshotsPreviewHeading, {
                    count: allowlistedItems.length,
                  })}
                </h3>
                <button
                  className="font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setSection("allowlist")}
                  type="button"
                >
                  {t(m.gardenSectionAllowlist)}
                </button>
              </div>
              {approvalsQuery.isPending ? (
                <div className="flex items-center gap-2 py-2 text-app-muted">
                  <Spinner size={14} />
                  <span>{t(m.gardenAllowlistLoading)}</span>
                </div>
              ) : allowlistedItems.length === 0 ? (
                <p className="text-app-muted">
                  {t(m.gardenSnapshotsPreviewEmpty)}
                </p>
              ) : (
                <ul className="flex flex-wrap gap-1.5">
                  {allowlistedItems.map((item) => (
                    <li
                      className="inline-flex items-center gap-1.5 rounded-md border border-app-border bg-app-surface px-2 py-1 text-[11px] text-app-ink"
                      key={item.page_key}
                    >
                      <span className="font-medium">
                        {item.title || item.page_key}
                      </span>
                      <span className="text-app-muted">
                        ({item.collection})
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="font-medium text-app-muted">
                    {t(m.gardenSnapshotTitleLabel)}
                  </span>
                  <input
                    className="min-h-11 rounded-lg border border-app-border bg-app-surface px-2.5 text-xs text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9"
                    maxLength={200}
                    onChange={(event) => setSnapshotTitle(event.target.value)}
                    placeholder={t(m.gardenSnapshotTitlePlaceholder)}
                    type="text"
                    value={snapshotTitle}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-medium text-app-muted">
                    {t(m.gardenSnapshotDescriptionLabel)}
                  </span>
                  <input
                    className="min-h-11 rounded-lg border border-app-border bg-app-surface px-2.5 text-xs text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9"
                    maxLength={1000}
                    onChange={(event) =>
                      setSnapshotDescription(event.target.value)
                    }
                    placeholder={t(m.gardenSnapshotDescriptionPlaceholder)}
                    type="text"
                    value={snapshotDescription}
                  />
                </label>
              </div>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <GardenOptionCheckbox
                  checked={snapshotGuideEnabled}
                  label={t(m.gardenSnapshotGuideToggle)}
                  onChange={setSnapshotGuideEnabled}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    className="h-auto min-h-11 sm:min-h-8"
                    disabled={
                      allowlistedItems.length === 0 ||
                      publishHostedMutation.isPending ||
                      createSnapshotMutation.isPending
                    }
                    onClick={() => publishHostedMutation.mutate()}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={CloudUploadIcon} size={14} />
                    <span>
                      {publishHostedMutation.isPending
                        ? t(m.gardenCompanionPublishing)
                        : t(m.gardenCompanionPublishAction)}
                    </span>
                  </Button>
                  <Button
                    className="h-auto min-h-11 sm:min-h-8"
                    disabled={
                      allowlistedItems.length === 0 ||
                      createSnapshotMutation.isPending ||
                      publishHostedMutation.isPending
                    }
                    onClick={() => createSnapshotMutation.mutate()}
                    size="compact"
                    tone="primary"
                  >
                    <Icon icon={Shield01Icon} size={14} />
                    <span>
                      {createSnapshotMutation.isPending
                        ? t(m.gardenSnapshotPublishing)
                        : t(m.gardenSnapshotPublishAction)}
                    </span>
                  </Button>
                </div>
              </div>
            </section>

            <section aria-label={t(m.gardenSnapshotsListHeading)}>
              <h3 className="mb-2 text-xs font-semibold text-app-ink">
                {t(m.gardenSnapshotsListHeading)}
              </h3>
              {revokeError ? (
                <p
                  className="mb-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
                  role="alert"
                >
                  {revokeError}
                </p>
              ) : null}
              {snapshotsQuery.isPending ? (
                <div className="flex items-center gap-2 py-6 text-xs text-app-muted">
                  <Spinner size={14} />
                  <span>{t(m.gardenSnapshotsLoading)}</span>
                </div>
              ) : snapshotsQuery.isError ? (
                <p
                  className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-3 text-xs text-[var(--app-status-danger-text)]"
                  role="alert"
                >
                  {t(m.gardenSnapshotsLoadFailed)}
                </p>
              ) : snapshots.length === 0 ? (
                <p className="rounded-lg border border-app-border bg-app-surface-soft px-3 py-4 text-xs text-app-muted">
                  {t(m.gardenSnapshotsListEmpty)}
                </p>
              ) : (
                <ul className="space-y-1.5 text-xs">
                  {snapshots.map((snap) => {
                    const confirming = confirmRevokeId === snap.id;
                    return (
                      <li
                        className="flex flex-col gap-2 rounded-lg border border-app-border bg-app-surface px-3 py-2.5"
                        key={snap.id}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate font-medium text-app-ink">
                                {snap.title}
                              </span>
                              <span className="rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-[11px] text-app-muted">
                                {t(m.gardenSnapshotPageCount, {
                                  count: Number.isFinite(snap.page_count)
                                    ? snap.page_count
                                    : 0,
                                })}
                              </span>
                              {snap.guide_enabled ? (
                                <span className="inline-flex items-center gap-1 rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-[11px] text-app-ink">
                                  <Icon icon={SparklesIcon} size={11} />
                                  <span>{t(m.gardenSnapshotGuideBadge)}</span>
                                </span>
                              ) : null}
                              <span
                                className={
                                  snap.revoked
                                    ? "rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-[11px] text-app-muted"
                                    : "rounded-full border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-status-success-text)]"
                                }
                              >
                                {snap.revoked
                                  ? t(m.gardenSnapshotRevokedBadge)
                                  : t(m.gardenSnapshotActiveBadge)}
                              </span>
                            </div>
                            <p className="mt-1 text-[11px] text-app-muted">
                              {formatDateTime(
                                snap.created_at,
                                undefined,
                                formatLocale(),
                              )}
                            </p>
                          </div>
                          {!snap.revoked && !confirming ? (
                            <Button
                              className="h-auto min-h-11 sm:min-h-8"
                              data-voice-risk="confirm"
                              disabled={revokingId === snap.id}
                              onClick={() => {
                                setRevokeError(null);
                                setConfirmRevokeId(snap.id);
                              }}
                              size="compact"
                              tone="ghost"
                            >
                              <Icon icon={Delete02Icon} size={13} />
                              <span>{t(m.gardenSnapshotRevokeAction)}</span>
                            </Button>
                          ) : null}
                        </div>
                        {!snap.revoked && confirming ? (
                          <div
                            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
                            role="region"
                          >
                            <span>{t(m.gardenSnapshotRevokeConfirmHint)}</span>
                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                className="h-auto min-h-11 sm:min-h-9"
                                data-voice-close
                                disabled={revokingId === snap.id}
                                onClick={() => setConfirmRevokeId(null)}
                                size="compact"
                                tone="secondary"
                              >
                                {t(commonMessages.cancel)}
                              </Button>
                              <Button
                                className="h-auto min-h-11 sm:min-h-9"
                                data-voice-risk="confirm"
                                disabled={revokingId === snap.id}
                                onClick={() =>
                                  revokeSnapshotMutation.mutate(snap.id)
                                }
                                size="compact"
                                tone="danger"
                              >
                                <Icon icon={Delete02Icon} size={13} />
                                <span>
                                  {revokingId === snap.id
                                    ? t(m.gardenSnapshotRevoking)
                                    : t(m.gardenSnapshotRevokeConfirmAction)}
                                </span>
                              </Button>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
