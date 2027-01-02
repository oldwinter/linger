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
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { formatDateTime } from "@/lib/date-format";
import {
  isRejectedUrlInput,
  sanitizeCompanionPublicUrl,
} from "@/lib/garden-payload-guards";

import { companionMessages as m } from "./companion.messages";
import { formatCompanionError } from "./companion-error";
import { downloadLocalGardenBundle } from "./companion-garden-export";
import { companionGardenUrlMessages as urlM } from "./companion-garden-url.messages";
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
import {
  CompanionCard,
  CompanionMetaRow,
  CompanionSecretBlockedCard,
  CompanionSection,
} from "./companion-ui";

const COPY_FEEDBACK_MS = 1_800;

interface SafeCompanionGardenEntry {
  readonly bundle_sha256: string;
  readonly custom_domain: string;
  readonly custom_domain_status: CompanionGardenDeployment["custom_domain_status"];
  readonly hasRejectedPublicUrl: boolean;
  readonly page_count: number;
  readonly published_at: string;
  readonly safePublicUrl: string | null;
  readonly slug: string;
  readonly status: CompanionGardenDeployment["status"];
  readonly title: string;
  readonly updated_at: string;
  readonly verification_token: string;
}

function normalizeCompanionGardens(
  items: unknown,
): readonly SafeCompanionGardenEntry[] {
  if (!Array.isArray(items)) return [];
  const normalized: SafeCompanionGardenEntry[] = [];
  const seenSlugs = new Set<string>();
  for (const entry of items) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const slug = typeof rec.slug === "string" ? rec.slug.trim() : "";
    if (!slug || seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    const safePublicUrl = sanitizeCompanionPublicUrl(rec.public_url);
    const domainStatus =
      rec.custom_domain_status === "pending" ||
      rec.custom_domain_status === "verified" ||
      rec.custom_domain_status === "failed"
        ? rec.custom_domain_status
        : "none";
    normalized.push({
      bundle_sha256:
        typeof rec.bundle_sha256 === "string" ? rec.bundle_sha256 : "",
      custom_domain:
        typeof rec.custom_domain === "string" ? rec.custom_domain : "",
      custom_domain_status: domainStatus,
      hasRejectedPublicUrl: isRejectedUrlInput(rec.public_url, safePublicUrl),
      page_count:
        typeof rec.page_count === "number" && Number.isFinite(rec.page_count)
          ? rec.page_count
          : 0,
      published_at:
        typeof rec.published_at === "string" ? rec.published_at : "",
      safePublicUrl,
      slug,
      status: rec.status === "published" ? "published" : "unpublished",
      title: typeof rec.title === "string" ? rec.title : "",
      updated_at: typeof rec.updated_at === "string" ? rec.updated_at : "",
      verification_token:
        typeof rec.verification_token === "string"
          ? rec.verification_token
          : "",
    });
  }
  return normalized;
}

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
  const [exportWarning, setExportWarning] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<CompanionSecretBlockedResponse | null>(
    null,
  );
  const [confirmUnpublishSlug, setConfirmUnpublishSlug] = useState<
    string | null
  >(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [domainDrafts, setDomainDrafts] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [domainResponses, setDomainResponses] = useState<
    ReadonlyMap<string, CompanionGardenCustomDomainResponse>
  >(() => new Map());
  const copyTimerRef = useRef<number | undefined>(undefined);
  const publishInFlightRef = useRef(false);
  const unpublishInFlightRef = useRef(false);
  const customDomainInFlightRef = useRef(false);

  useEffect(
    () => () => {
      window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const publishMutation = useMutation({
    mutationFn: async (options: {
      readonly localOnly: boolean;
      readonly slug?: string;
      readonly title?: string;
    }) => {
      const outcome = await publishCompanionGarden(client, tenantId, {
        local_only: options.localOnly,
        ...(options.slug ? { slug: options.slug } : {}),
        ...(options.title ? { title: options.title } : {}),
      });
      if (outcome.blocked || !outcome.garden.local_only) {
        return { downloaded: null, outcome };
      }
      const downloaded = await downloadLocalGardenBundle(outcome.garden);
      return { downloaded, outcome };
    },
    onError: () => {
      setBlocked(null);
      setExportWarning(null);
      setNotice(null);
    },
    onSuccess: ({ downloaded, outcome }) => {
      if (outcome.blocked) {
        setNotice(null);
        setExportWarning(null);
        setBlocked(outcome.response);
        return;
      }
      setBlocked(null);
      if (outcome.garden.local_only) {
        if (downloaded && downloaded.fileCount > 0) {
          setExportWarning(null);
          setNotice(
            t(m.gardenLocalExportDownloaded, {
              digest: shortKeyDigest(outcome.garden.bundle_sha256),
              filename: downloaded.filename,
              pages: outcome.garden.page_count,
            }),
          );
        } else {
          setNotice(null);
          setExportWarning(
            t(m.gardenLocalExportEmpty, { pages: outcome.garden.page_count }),
          );
        }
      } else {
        setExportWarning(null);
        setNotice(
          t(m.gardenPublishedDone, { pages: outcome.garden.page_count }),
        );
      }
      void invalidateCompanionQueries(queryClient, tenantId);
    },
    onSettled: () => {
      publishInFlightRef.current = false;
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
    onSettled: () => {
      unpublishInFlightRef.current = false;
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
      if (!response || typeof response.slug !== "string" || !response.slug) {
        return;
      }
      setDomainResponses((prev) => {
        const next = new Map(prev);
        next.set(response.slug, response);
        return next;
      });
      void invalidateCompanionQueries(queryClient, tenantId);
    },
    onSettled: () => {
      customDomainInFlightRef.current = false;
    },
  });

  function handlePublish(options: {
    readonly localOnly: boolean;
    readonly slug?: string;
    readonly title?: string;
  }) {
    if (publishInFlightRef.current || publishMutation.isPending) return;
    publishInFlightRef.current = true;
    publishMutation.mutate(options);
  }

  function handleUnpublish(slug: string) {
    if (unpublishInFlightRef.current || unpublishMutation.isPending) return;
    unpublishInFlightRef.current = true;
    unpublishMutation.mutate(slug);
  }

  function handleCustomDomain(input: {
    readonly domain: string;
    readonly slug: string;
    readonly verify: boolean;
  }) {
    if (customDomainInFlightRef.current || customDomainMutation.isPending) {
      return;
    }
    customDomainInFlightRef.current = true;
    customDomainMutation.mutate(input);
  }

  const copyText = async (key: string, value: string) => {
    window.clearTimeout(copyTimerRef.current);
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      copyTimerRef.current = window.setTimeout(
        () => setCopiedKey(null),
        COPY_FEEDBACK_MS,
      );
    } catch {
      setCopiedKey(null);
      setCopyError(t(uxr.copyFailed));
    }
  };

  const copyPublicUrl = async (key: string, rawUrl: unknown) => {
    const safeUrl = sanitizeCompanionPublicUrl(rawUrl);
    if (!safeUrl) return;
    await copyText(key, safeUrl);
  };

  const hostedPublishDisabled =
    status.air_gapped ||
    status.mode === "local_only" ||
    publishMutation.isPending;

  const gardens = normalizeCompanionGardens(status.gardens);

  return (
    <CompanionSection
      actions={
        <>
          <Button
            loading={publishMutation.isPending}
            onClick={() => handlePublish({ localOnly: true })}
            size="compact"
            tone="secondary"
          >
            <Icon icon={Download04Icon} size={14} />
            <span>{t(m.gardenLocalExportAction)}</span>
          </Button>
          <Button
            data-voice-risk="never"
            disabled={hostedPublishDisabled}
            loading={publishMutation.isPending}
            onClick={() => handlePublish({ localOnly: false })}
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
      {copyError ? (
        <FormFeedback tone="danger">{copyError}</FormFeedback>
      ) : null}
      {exportWarning ? (
        <FormFeedback tone="danger">{exportWarning}</FormFeedback>
      ) : null}
      {publishMutation.isError ? (
        <FormFeedback tone="danger">
          {formatCompanionError(publishMutation.error, t)}
        </FormFeedback>
      ) : null}
      {unpublishMutation.isError ? (
        <FormFeedback tone="danger">
          {formatCompanionError(unpublishMutation.error, t)}
        </FormFeedback>
      ) : null}
      {customDomainMutation.isError ? (
        <FormFeedback tone="danger">
          {formatCompanionError(customDomainMutation.error, t)}
        </FormFeedback>
      ) : null}

      {blocked ? (
        <CompanionSecretBlockedCard
          blocked={blocked}
          summary={t(m.gardenBlockedSummary)}
          title={t(m.gardenBlockedTitle)}
        />
      ) : null}

      <CompanionCard>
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
                domainDrafts.get(garden.slug) ?? garden.custom_domain ?? "";
              const domainInfo = domainResponses.get(garden.slug);
              const activeDomain =
                (typeof domainInfo?.domain === "string"
                  ? domainInfo.domain
                  : "") ||
                garden.custom_domain ||
                domainInput;
              const verificationToken =
                (typeof domainInfo?.verification_token === "string"
                  ? domainInfo.verification_token
                  : "") || garden.verification_token;
              const cnameTarget =
                typeof domainInfo?.cname_target === "string"
                  ? domainInfo.cname_target
                  : "";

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
                      <CompanionMetaRow>
                        {garden.safePublicUrl ? (
                          <span className="truncate font-mono text-foreground">
                            {garden.safePublicUrl}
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
                      </CompanionMetaRow>
                      {garden.hasRejectedPublicUrl ? (
                        <div
                          className="mt-1.5 flex items-start gap-1.5 rounded-md border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-2.5 py-1.5 text-xs text-[var(--app-status-danger-text)]"
                          data-testid="companion-garden-unsafe-url-notice"
                          role="alert"
                        >
                          <Icon
                            className="mt-0.5 shrink-0"
                            icon={Alert02Icon}
                            size={13}
                          />
                          <span>{t(urlM.unsafePublicUrlNotice)}</span>
                        </div>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {garden.safePublicUrl ? (
                        <>
                          <Button
                            onClick={() =>
                              void copyPublicUrl(
                                `url:${garden.slug}`,
                                garden.safePublicUrl,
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
                            href={garden.safePublicUrl}
                            rel="noopener noreferrer"
                            target="_blank"
                          >
                            <Icon icon={LinkSquare02Icon} size={13} />
                            <span>{t(m.gardenOpenUrlAction)}</span>
                          </a>
                        </>
                      ) : null}
                      <Button
                        data-voice-risk="never"
                        disabled={hostedPublishDisabled}
                        onClick={() =>
                          handlePublish({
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
                            onClick={() => handleUnpublish(garden.slug)}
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
                          onChange={(event) => {
                            customDomainMutation.reset();
                            const nextValue = event.target.value;
                            setDomainDrafts((prev) => {
                              const next = new Map(prev);
                              next.set(garden.slug, nextValue);
                              return next;
                            });
                          }}
                          placeholder={t(m.gardenCustomDomainPlaceholder)}
                          type="text"
                          value={domainInput}
                        />
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            data-voice-risk="never"
                            disabled={
                              status.air_gapped ||
                              domainInput.trim().length < 3 ||
                              customDomainMutation.isPending
                            }
                            onClick={() =>
                              handleCustomDomain({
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
                            data-voice-risk="never"
                            disabled={
                              status.air_gapped ||
                              !activeDomain.trim() ||
                              customDomainMutation.isPending
                            }
                            loading={customDomainMutation.isPending}
                            onClick={() =>
                              handleCustomDomain({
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
      </CompanionCard>
    </CompanionSection>
  );
}
