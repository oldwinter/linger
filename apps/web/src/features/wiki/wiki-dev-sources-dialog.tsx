import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubUpdateWikiDevSourcePolicyRequest,
  TeamHubWikiDevSourceKind,
  TeamHubWikiDevSourcePolicy,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { wikiMessages as m } from "./wiki.messages";

const ALL_DEV_SOURCE_KINDS: readonly TeamHubWikiDevSourceKind[] = [
  "agent_report",
  "github_pr",
  "github_issue",
  "web_clip",
];

const KIND_LABELS = {
  agent_report: m.devSourcesKindAgentReport,
  github_pr: m.devSourcesKindGithubPr,
  github_issue: m.devSourcesKindGithubIssue,
  web_clip: m.devSourcesKindWebClip,
} as const;

export function wikiDevSourcePolicyQueryKey(tenantId: string) {
  return [
    "teamhub",
    tenantId,
    "personal-wiki",
    "dev-sources",
    "policy",
  ] as const;
}

export function wikiDevSourcePolicyQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    enabled: Boolean(tenantId),
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/personal-wiki/dev-sources/policy",
          { params: { path: { tenantId } } },
        ),
      ),
    queryKey: wikiDevSourcePolicyQueryKey(tenantId),
    staleTime: 30_000,
  });
}

function parseListInput(raw: string): string[] {
  return raw
    .split(/[\n,]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

interface PolicyFormProps {
  initialPolicy: TeamHubWikiDevSourcePolicy;
  onClose: () => void;
  tenantId: string;
}

function WikiDevSourcesPolicyForm({
  initialPolicy,
  onClose,
  tenantId,
}: PolicyFormProps) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const formId = useId();
  const [enabledKinds, setEnabledKinds] = useState<TeamHubWikiDevSourceKind[]>(
    () => [...initialPolicy.enabled_kinds],
  );
  const [requireFinalized, setRequireFinalized] = useState(
    () => initialPolicy.require_finalized_reports,
  );
  const [reposText, setReposText] = useState(() =>
    initialPolicy.allowed_github_repos.join("\n"),
  );
  const [domainsText, setDomainsText] = useState(() =>
    initialPolicy.allowed_web_domains.join("\n"),
  );
  const [extensionsText, setExtensionsText] = useState(() =>
    initialPolicy.blocked_extensions.join(", "),
  );
  const [maxKbText, setMaxKbText] = useState(() =>
    String(Math.round(initialPolicy.max_content_bytes / 1024)),
  );
  const [minProseText, setMinProseText] = useState(() =>
    String(initialPolicy.min_prose_bytes),
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const mutation = useMutation({
    mutationFn: (body: TeamHubUpdateWikiDevSourcePolicyRequest) =>
      teamHubData(
        client.api.PUT(
          "/v0/tenants/{tenantId}/personal-wiki/dev-sources/policy",
          {
            body,
            params: { path: { tenantId } },
          },
        ),
      ),
    onSuccess: (updated) => {
      queryClient.setQueryData(wikiDevSourcePolicyQueryKey(tenantId), updated);
      setValidationError(null);
      setSavedNotice(true);
    },
  });

  const toggleKind = (kind: TeamHubWikiDevSourceKind) => {
    setSavedNotice(false);
    setEnabledKinds((current) =>
      current.includes(kind)
        ? current.filter((item) => item !== kind)
        : [...current, kind],
    );
  };

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavedNotice(false);
    const maxKb = Number(maxKbText.trim());
    const minProse = Number(minProseText.trim());
    if (
      !Number.isInteger(maxKb) ||
      maxKb < 1 ||
      maxKb > 4096 ||
      !Number.isInteger(minProse) ||
      minProse < 0 ||
      minProse > 10000
    ) {
      setValidationError(t(m.devSourcesInvalidBounds));
      return;
    }
    setValidationError(null);
    mutation.mutate({
      allowed_github_repos: parseListInput(reposText),
      allowed_web_domains: parseListInput(domainsText),
      blocked_extensions: parseListInput(extensionsText),
      enabled_kinds: enabledKinds,
      max_content_bytes: maxKb * 1024,
      min_prose_bytes: minProse,
      require_finalized_reports: requireFinalized,
    });
  };

  const errorMessage =
    validationError ??
    (mutation.error
      ? mutation.error.message || t(m.devSourcesSaveFailed)
      : null);

  return (
    <form className="space-y-4" id={formId} onSubmit={handleSubmit}>
      <fieldset className="space-y-2">
        <legend className="text-xs font-semibold text-foreground">
          {t(m.devSourcesEnabledKinds)}
        </legend>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {ALL_DEV_SOURCE_KINDS.map((kind) => {
            const checked = enabledKinds.includes(kind);
            return (
              <label
                className="flex cursor-pointer items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground transition-colors hover:border-border-hover"
                key={kind}
              >
                <input
                  checked={checked}
                  className="size-4 accent-foreground"
                  onChange={() => toggleKind(kind)}
                  type="checkbox"
                />
                <span>{t(KIND_LABELS[kind])}</span>
              </label>
            );
          })}
        </div>
      </fieldset>

      <div className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/30 px-3 py-2.5">
        <input
          checked={requireFinalized}
          className="mt-0.5 size-4 accent-foreground"
          id={`${formId}-require-finalized`}
          onChange={(event) => {
            setSavedNotice(false);
            setRequireFinalized(event.target.checked);
          }}
          type="checkbox"
        />
        <label
          className="min-w-0 flex-1 cursor-pointer"
          htmlFor={`${formId}-require-finalized`}
        >
          <span className="block text-xs font-medium text-foreground">
            {t(m.devSourcesRequireFinalized)}
          </span>
          <span className="mt-0.5 block text-[11px] text-muted-foreground">
            {t(m.devSourcesRequireFinalizedHint)}
          </span>
        </label>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-foreground">
            {t(m.devSourcesAllowedRepos)}
          </span>
          <span className="block text-[11px] text-muted-foreground">
            {t(m.devSourcesAllowedReposHint)}
          </span>
          <textarea
            className="min-h-20 w-full rounded-lg border border-border bg-app-surface px-2.5 py-2 font-mono text-xs text-foreground outline-none focus:border-foreground focus:ring-2 focus:ring-ring/40"
            onChange={(event) => {
              setSavedNotice(false);
              setReposText(event.target.value);
            }}
            placeholder={t(m.devSourcesAllowedReposPlaceholder)}
            rows={3}
            value={reposText}
          />
        </label>

        <label className="block space-y-1">
          <span className="block text-xs font-medium text-foreground">
            {t(m.devSourcesAllowedDomains)}
          </span>
          <span className="block text-[11px] text-muted-foreground">
            {t(m.devSourcesAllowedDomainsHint)}
          </span>
          <textarea
            className="min-h-20 w-full rounded-lg border border-border bg-app-surface px-2.5 py-2 font-mono text-xs text-foreground outline-none focus:border-foreground focus:ring-2 focus:ring-ring/40"
            onChange={(event) => {
              setSavedNotice(false);
              setDomainsText(event.target.value);
            }}
            placeholder={t(m.devSourcesAllowedDomainsPlaceholder)}
            rows={3}
            value={domainsText}
          />
        </label>
      </div>

      <label className="block space-y-1">
        <span className="block text-xs font-medium text-foreground">
          {t(m.devSourcesBlockedExtensions)}
        </span>
        <span className="block text-[11px] text-muted-foreground">
          {t(m.devSourcesBlockedExtensionsHint)}
        </span>
        <input
          className="h-9 w-full rounded-lg border border-border bg-app-surface px-2.5 font-mono text-xs text-foreground outline-none focus:border-foreground focus:ring-2 focus:ring-ring/40"
          onChange={(event) => {
            setSavedNotice(false);
            setExtensionsText(event.target.value);
          }}
          placeholder={t(m.devSourcesBlockedExtensionsPlaceholder)}
          type="text"
          value={extensionsText}
        />
      </label>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-foreground">
            {t(m.devSourcesMaxContentKb)}
          </span>
          <input
            className="h-9 w-full rounded-lg border border-border bg-app-surface px-2.5 text-xs text-foreground tabular-nums outline-none focus:border-foreground focus:ring-2 focus:ring-ring/40"
            max={4096}
            min={1}
            onChange={(event) => {
              setSavedNotice(false);
              setMaxKbText(event.target.value);
            }}
            type="number"
            value={maxKbText}
          />
        </label>

        <label className="block space-y-1">
          <span className="block text-xs font-medium text-foreground">
            {t(m.devSourcesMinProseBytes)}
          </span>
          <input
            className="h-9 w-full rounded-lg border border-border bg-app-surface px-2.5 text-xs text-foreground tabular-nums outline-none focus:border-foreground focus:ring-2 focus:ring-ring/40"
            max={10000}
            min={0}
            onChange={(event) => {
              setSavedNotice(false);
              setMinProseText(event.target.value);
            }}
            type="number"
            value={minProseText}
          />
        </label>
      </div>

      {errorMessage ? (
        <p className="text-xs text-app-danger" role="alert">
          {errorMessage}
        </p>
      ) : null}

      {savedNotice ? (
        <p className="text-xs text-foreground" role="status">
          {t(m.devSourcesSaved)}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2 pt-2">
        <Button
          data-voice-close
          onClick={onClose}
          size="compact"
          tone="ghost"
          type="button"
        >
          {t(commonMessages.close)}
        </Button>
        <Button
          data-voice-risk="confirm"
          loading={mutation.isPending}
          size="compact"
          tone="primary"
          type="submit"
        >
          {mutation.isPending ? t(m.devSourcesSaving) : t(m.devSourcesSave)}
        </Button>
      </div>
    </form>
  );
}

/** Modal dialog for configuring the Human owner's Personal Wiki developer source whitelist. */
export function WikiDevSourcesDialog({
  onClose,
  tenantId,
}: {
  onClose: () => void;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const policyQuery = useQuery(
    wikiDevSourcePolicyQueryOptions(client, tenantId),
  );

  return (
    <ModalDialog
      description={t(m.devSourcesDescription)}
      onClose={onClose}
      size="lg"
      title={t(m.devSourcesTitle)}
    >
      <div className="px-5 pt-1 pb-2">
        {policyQuery.isPending ? (
          <div
            className="flex items-center gap-2 py-8 text-xs text-muted-foreground"
            role="status"
          >
            <Spinner size={14} />
            <span>{t(commonMessages.loading)}</span>
          </div>
        ) : policyQuery.error || !policyQuery.data ? (
          <div className="space-y-3 py-4" role="alert">
            <p className="text-xs text-app-danger">
              {policyQuery.error?.message || t(m.devSourcesLoadFailed)}
            </p>
            <Button
              onClick={() => void policyQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : (
          <WikiDevSourcesPolicyForm
            initialPolicy={policyQuery.data}
            key={policyQuery.data.updated_at}
            onClose={onClose}
            tenantId={tenantId}
          />
        )}
      </div>
    </ModalDialog>
  );
}
