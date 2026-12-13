import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  Globe02Icon,
  LinkSquare02Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { SettingsCard, SettingsSection } from "@/features/settings/settings-ui";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import { companionMessages as m } from "./companion.messages";
import {
  bindCompanionGardenCustomDomain,
  invalidateCompanionQueries,
  publishCompanionGarden,
  shortKeyDigest,
  unpublishCompanionGarden,
  type CompanionGardenCustomDomainResponse,
  type CompanionGardenDeployment,
  type CompanionSecretBlockedResponse,
  type CompanionStatus,
} from "./companion-queries";

const COPY_FEEDBACK_MS = 1_800;

function domainStatusLabel(
  status: CompanionGardenDeployment["custom_domain_status"],
) {
  switch (status) {
    case "pending":
      return {
        text: m.gardenCustomDomainStatusPending,
        tone: "warning" as const,
      };
    case "verified":
      return {
        text: m.gardenCustomDomainStatusVerified,
        tone: "success" as const,
      };
    case "failed":
      return {
        text: m.gardenCustomDomainStatusFailed,
        tone: "danger" as const,
      };
    default:
      return { text: m.gardenCustomDomainStatusNone, tone: "neutral" as const };
  }
}

export function CompanionGardenSection({
  expert,
  status,
  tenantId,
}: {
  expert: boolean;
  status: CompanionStatus;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const [notice, setNotice] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<CompanionSecretBlockedResponse | null>(
    null,
  );
  const [confirmUnpublishSlug, setConfirmUnpublishSlug] = useState<
    string | null
  >(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [domainDrafts, setDomainDrafts] = useState<Record<string, string>>({});
  const [domainResponses, setDomainResponses] = useState<
    Record<string, CompanionGardenCustomDomainResponse>
  >({});
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const publishMutation = useMutation({
    mutationFn: (options: {
      readonly localOnly: boolean;
      readonly slug?: string;
      readonly title?: string;
    }) =>
      publishCompanionGarden(client, tenantId, {
        local_only: options.localOnly,
        ...(options.slug ? { slug: options.slug } : {}),
        ...(options.title ? { title: options.title } : {}),
      }),
    onError: () => {
      setBlocked(null);
      setNotice(null);
    },
    onSuccess: (outcome) => {
      if (outcome.blocked) {
        setNotice(null);
        setBlocked(outcome.response);
        return;
      }
      setBlocked(null);
      if (outcome.garden.local_only) {
        setNotice(
          t(m.gardenLocalExportDone, {
            digest: shortKeyDigest(outcome.garden.bundle_sha256),
            pages: outcome.garden.page_count,
          }),
        );
      } else {
        setNotice(
          t(m.gardenPublishedDone, { pages: outcome.garden.page_count }),
        );
      }
      void invalidateCompanionQueries(queryClient, tenantId);
    },
  });

  const unpublishMutation = useMutation({
    mutationFn: (slug: string) =>
      unpublishCompanionGarden(client, tenantId, slug),
    onSuccess: () => {
      setConfirmUnpublishSlug(null);
      setNotice(t(m.gardenUnpublishedDone));
      void invalidateCompanionQueries(queryClient, tenantId);
    },
  });

  const customDomainMutation = useMutation({
    mutationFn: ({
      domain,
      slug,
      verify,
    }: {
      readonly domain: string;
      readonly slug: string;
      readonly verify: boolean;
    }) =>
      bindCompanionGardenCustomDomain(client, tenantId, slug, {
        domain: domain.trim(),
        verify,
      }),
    onSuccess: (response) => {
      setDomainResponses((prev) => ({ ...prev, [response.slug]: response }));
      void invalidateCompanionQueries(queryClient, tenantId);
    },
  });

  const copyText = async (key: string, value: string) => {
    window.clearTimeout(copyTimerRef.current);
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      copyTimerRef.current = window.setTimeout(
        () => setCopiedKey(null),
        COPY_FEEDBACK_MS,
      );
    } catch {
      setCopiedKey(null);
    }
  };

  const hostedPublishDisabled =
    status.air_gapped ||
    status.mode === "local_only" ||
    publishMutation.isPending;

  const gardens = Array.isArray(status.gardens) ? status.gardens : [];

  return (
    <SettingsSection
      actions={
        <>
          <Button
            loading={publishMutation.isPending}
            onClick={() => publishMutation.mutate({ localOnly: true })}
            size="compact"
            tone="secondary"
          >
            <Icon icon={Download04Icon} size={14} />
            <span>{t(m.gardenLocalExportAction)}</span>
          </Button>
          <Button
            disabled={hostedPublishDisabled}
            loading={publishMutation.isPending}
            onClick={() => publishMutation.mutate({ localOnly: false })}
            size="compact"
            tone="primary"
          >
            <Icon icon={Globe02Icon} size={14} />
            <span>
              {publishMutation.isPending
                ? t(m.gardenPublishingAction)
                : t(m.gardenPublishNowAction)}
            </span>
          </Button>
        </>
      }
      description={t(m.gardenSectionDescription)}
      title={t(m.gardenSectionTitle)}
    >
      {notice ? <FormFeedback tone="success">{notice}</FormFeedback> : null}
      {publishMutation.isError ? (
        <FormFeedback tone="danger">
          {publishMutation.error.message}
        </FormFeedback>
      ) : null}
      {unpublishMutation.isError ? (
        <FormFeedback tone="danger">
          {unpublishMutation.error.message}
        </FormFeedback>
      ) : null}
      {customDomainMutation.isError ? (
        <FormFeedback tone="danger">
          {customDomainMutation.error.message}
        </FormFeedback>
      ) : null}

      {blocked ? (
        <div
          className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-3 text-xs text-[var(--app-status-danger-text)]"
          role="alert"
        >
          <div className="flex items-start gap-2">
            <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={15} />
            <div className="min-w-0 flex-1 space-y-1.5">
              <p className="font-semibold">{t(m.gardenBlockedTitle)}</p>
              <p className="opacity-90">{t(m.gardenBlockedSummary)}</p>
              <ul className="space-y-1">
                {blocked.findings.map((finding) => (
                  <li
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-[11px] text-foreground"
                    key={`${finding.file}:${finding.line}:${finding.column}:${finding.rule}`}
                  >
                    <span className="[overflow-wrap:anywhere]">
                      {finding.masked_location}
                    </span>
                    <span className="text-muted-foreground">
                      {finding.severity} · {finding.rule}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      ) : null}

      <SettingsCard>
        {gardens.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-muted-foreground">
            {t(m.gardenListEmpty)}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {gardens.map((garden) => {
              const confirming = confirmUnpublishSlug === garden.slug;
              const domainStatus = domainStatusLabel(
                garden.custom_domain_status,
              );
              const domainInput =
                domainDrafts[garden.slug] ?? garden.custom_domain ?? "";
              const domainInfo = domainResponses[garden.slug];
              const activeDomain =
                domainInfo?.domain || garden.custom_domain || domainInput;
              const verificationToken =
                domainInfo?.verification_token || garden.verification_token;
              const cnameTarget = domainInfo?.cname_target || "";

              return (
                <li className="space-y-3 px-4 py-3" key={garden.slug}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {garden.title || garden.slug}
                        </span>
                        <StatusPill
                          tone={
                            garden.status === "published"
                              ? "success"
                              : "neutral"
                          }
                        >
                          {garden.status === "published"
                            ? t(m.gardenStatusPublished)
                            : t(m.gardenStatusUnpublished)}
                        </StatusPill>
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {t(m.gardenPageCount, { count: garden.page_count })}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        {garden.public_url ? (
                          <span className="truncate font-mono text-foreground">
                            {garden.public_url}
                          </span>
                        ) : null}
                        <span>
                          {formatDateTime(
                            garden.updated_at || garden.published_at,
                            undefined,
                            formatLocale(),
                          )}
                        </span>
                        {expert && garden.bundle_sha256 ? (
                          <span className="font-mono text-[11px]">
                            {t(m.gardenBundleHashLabel, {
                              digest: shortKeyDigest(garden.bundle_sha256),
                            })}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {garden.public_url ? (
                        <>
                          <Button
                            onClick={() =>
                              void copyText(
                                `url:${garden.slug}`,
                                garden.public_url,
                              )
                            }
                            size="compact"
                            tone="ghost"
                          >
                            <Icon
                              icon={
                                copiedKey === `url:${garden.slug}`
                                  ? CheckmarkCircle02Icon
                                  : Copy01Icon
                              }
                              size={13}
                            />
                            <span>
                              {copiedKey === `url:${garden.slug}`
                                ? t(m.gardenCopiedUrlAction)
                                : t(m.gardenCopyUrlAction)}
                            </span>
                          </Button>
                          <a
                            className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2.5 text-xs font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            href={garden.public_url}
                            rel="noopener noreferrer"
                            target="_blank"
                          >
                            <Icon icon={LinkSquare02Icon} size={13} />
                            <span>{t(m.gardenOpenUrlAction)}</span>
                          </a>
                        </>
                      ) : null}
                      <Button
                        disabled={hostedPublishDisabled}
                        onClick={() =>
                          publishMutation.mutate({
                            localOnly: false,
                            slug: garden.slug,
                            title: garden.title,
                          })
                        }
                        size="compact"
                        tone="secondary"
                      >
                        <Icon icon={RefreshIcon} size={13} />
                        <span>{t(m.gardenRepublishAction)}</span>
                      </Button>
                      {confirming ? (
                        <>
                          <Button
                            disabled={unpublishMutation.isPending}
                            onClick={() => setConfirmUnpublishSlug(null)}
                            size="compact"
                            tone="ghost"
                          >
                            {t(commonMessages.cancel)}
                          </Button>
                          <Button
                            data-voice-risk="never"
                            loading={unpublishMutation.isPending}
                            onClick={() =>
                              unpublishMutation.mutate(garden.slug)
                            }
                            size="compact"
                            tone="danger"
                          >
                            {t(m.gardenUnpublishConfirm)}
                          </Button>
                        </>
                      ) : (
                        <Button
                          data-voice-risk="never"
                          disabled={status.air_gapped}
                          onClick={() => setConfirmUnpublishSlug(garden.slug)}
                          size="compact"
                          tone="ghost"
                        >
                          <Icon icon={Delete02Icon} size={13} />
                          <span>{t(m.gardenUnpublishAction)}</span>
                        </Button>
                      )}
                    </div>
                  </div>

                  {expert ? (
                    <div
                      className="space-y-2.5 rounded-xl border border-border bg-muted/40 p-3 text-xs"
                      data-testid={`garden-custom-domain-${garden.slug}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-foreground">
                          {t(m.gardenCustomDomainHeading)}
                        </span>
                        <StatusPill tone={domainStatus.tone}>
                          {t(domainStatus.text)}
                        </StatusPill>
                      </div>
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                        <Field
                          className="flex-1"
                          label={t(m.gardenCustomDomainLabel)}
                          onChange={(event) =>
                            setDomainDrafts((prev) => ({
                              ...prev,
                              [garden.slug]: event.target.value,
                            }))
                          }
                          placeholder={t(m.gardenCustomDomainPlaceholder)}
                          type="text"
                          value={domainInput}
                        />
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            disabled={
                              status.air_gapped ||
                              domainInput.trim().length < 3 ||
                              customDomainMutation.isPending
                            }
                            onClick={() =>
                              customDomainMutation.mutate({
                                domain: domainInput,
                                slug: garden.slug,
                                verify: false,
                              })
                            }
                            size="compact"
                            tone="secondary"
                          >
                            {t(m.gardenCustomDomainBindAction)}
                          </Button>
                          <Button
                            disabled={
                              status.air_gapped ||
                              !activeDomain.trim() ||
                              customDomainMutation.isPending
                            }
                            loading={customDomainMutation.isPending}
                            onClick={() =>
                              customDomainMutation.mutate({
                                domain: activeDomain,
                                slug: garden.slug,
                                verify: true,
                              })
                            }
                            size="compact"
                            tone="primary"
                          >
                            {t(m.gardenCustomDomainVerifyAction)}
                          </Button>
                        </div>
                      </div>

                      {verificationToken && activeDomain ? (
                        <div className="space-y-2 rounded-lg border border-border bg-card p-2.5 text-[11px] text-muted-foreground">
                          <p className="text-foreground">
                            {t(m.gardenDnsStepTxt, { domain: activeDomain })}
                          </p>
                          <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 font-mono text-foreground">
                            <span className="truncate">
                              {verificationToken}
                            </span>
                            <Button
                              onClick={() =>
                                void copyText(
                                  `txt:${garden.slug}`,
                                  verificationToken,
                                )
                              }
                              size="compact"
                              tone="ghost"
                            >
                              {copiedKey === `txt:${garden.slug}`
                                ? t(m.gardenDnsCopied)
                                : t(m.gardenDnsCopy)}
                            </Button>
                          </div>
                          {cnameTarget ? (
                            <>
                              <p className="text-foreground">
                                {t(m.gardenDnsStepCname, {
                                  domain: activeDomain,
                                })}
                              </p>
                              <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 font-mono text-foreground">
                                <span className="truncate">{cnameTarget}</span>
                                <Button
                                  onClick={() =>
                                    void copyText(
                                      `cname:${garden.slug}`,
                                      cnameTarget,
                                    )
                                  }
                                  size="compact"
                                  tone="ghost"
                                >
                                  {copiedKey === `cname:${garden.slug}`
                                    ? t(m.gardenDnsCopied)
                                    : t(m.gardenDnsCopy)}
                                </Button>
                              </div>
                            </>
                          ) : null}
                          <p>{t(m.gardenDnsStepVerify)}</p>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
