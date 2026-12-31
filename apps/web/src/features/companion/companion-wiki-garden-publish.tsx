import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  CloudUploadIcon,
  Copy01Icon,
  LinkSquare02Icon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useInRouterContext, useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { wikiLivingMessages as m } from "@/features/wiki/wiki-living.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import {
  isRejectedUrlInput,
  normalizeSecretFindings,
  sanitizeCompanionPublicUrl,
} from "@/lib/garden-payload-guards";

import { companionGardenUrlMessages as urlM } from "./companion-garden-url.messages";

import {
  companionRootQueryKey,
  publishCompanionGarden,
  type PublishCompanionGardenResponse,
} from "./companion-queries";

type WikiGardenBlockedResponse =
  components["schemas"]["WikiGardenBlockedResponse"];

const COPY_FEEDBACK_MS = 1_800;

function CompanionManageLink({
  onBeforeNavigate,
  tenantId,
}: {
  onBeforeNavigate: () => void;
  tenantId: string;
}) {
  const t = useT();
  const inRouter = useInRouterContext();
  const to = `/t/${encodeURIComponent(tenantId)}/settings/companion`;
  if (!inRouter) {
    return (
      <a className="font-medium underline" href={to}>
        {t(m.gardenCompanionManageLink)}
      </a>
    );
  }
  return <SpaCompanionManageLink onBeforeNavigate={onBeforeNavigate} to={to} />;
}

function SpaCompanionManageLink({
  onBeforeNavigate,
  to,
}: {
  onBeforeNavigate: () => void;
  to: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  return (
    <a
      className={cn(
        "font-medium underline",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      )}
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
        onBeforeNavigate();
        void navigate(to);
      }}
    >
      {t(m.gardenCompanionManageLink)}
    </a>
  );
}

/**
 * Manages hosted Public Garden publishing to Companion from inside Wiki's
 * Public Garden dialog while forwarding HTTP 422 secret-scan findings to the
 * dialog's existing GardenBlockedAlertCard.
 */
export function useCompanionWikiGardenPublish({
  description,
  onBlocked,
  tenantId,
  title,
}: {
  description: string;
  onBlocked: (blocked: WikiGardenBlockedResponse | null) => void;
  tenantId: string;
  title: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [published, setPublished] =
    useState<PublishCompanionGardenResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const copyTimerRef = useRef<number | undefined>(undefined);
  const publishInFlightRef = useRef(false);

  useEffect(
    () => () => {
      window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const mutation = useMutation({
    mutationFn: () =>
      publishCompanionGarden(client, tenantId, {
        description: description.trim() || undefined,
        local_only: false,
        title: title.trim() || undefined,
      }),
    onError: (error) => {
      onBlocked(null);
      setPublished(null);
      setErrorMessage(
        error instanceof TeamHubError && error.message
          ? error.message
          : t(m.gardenCompanionPublishFailed),
      );
    },
    onSuccess: (outcome) => {
      setErrorMessage(null);
      if (outcome.blocked) {
        setPublished(null);
        const safeFindings = normalizeSecretFindings(
          outcome.response?.findings,
        );
        onBlocked({
          blocked: true,
          code:
            typeof outcome.response?.code === "string"
              ? outcome.response.code
              : "GARDEN_SECRET_SCAN_BLOCKED",
          findings: safeFindings.map((finding) => ({
            ...finding,
            severity:
              finding.severity.trim().toLowerCase() === "critical"
                ? "critical"
                : "high",
          })),
          message:
            typeof outcome.response?.message === "string"
              ? outcome.response.message
              : t(m.gardenCompanionPublishFailed),
        });
        return;
      }
      onBlocked(null);
      setPublished(outcome.garden);
      void queryClient.invalidateQueries({
        queryKey: companionRootQueryKey(tenantId),
      });
    },
    onSettled: () => {
      publishInFlightRef.current = false;
    },
  });

  const copyUrl = async (url: unknown) => {
    const safeUrl = sanitizeCompanionPublicUrl(url);
    if (!safeUrl) return;
    window.clearTimeout(copyTimerRef.current);
    try {
      await navigator.clipboard.writeText(safeUrl);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    copyTimerRef.current = window.setTimeout(
      () => setCopyState("idle"),
      COPY_FEEDBACK_MS,
    );
  };

  return {
    copyState,
    copyUrl,
    errorMessage,
    isPending: mutation.isPending,
    publish: () => {
      if (publishInFlightRef.current || mutation.isPending) return;
      publishInFlightRef.current = true;
      mutation.mutate();
    },
    published,
  };
}

export type CompanionWikiGardenPublishState = ReturnType<
  typeof useCompanionWikiGardenPublish
>;

export function CompanionWikiGardenPublishBanner({
  onClose,
  state,
  tenantId,
}: {
  onClose: () => void;
  state: CompanionWikiGardenPublishState;
  tenantId: string;
}) {
  const { copyState, copyUrl: onCopyUrl, errorMessage, published } = state;
  const t = useT();
  const safePublicUrl = published
    ? sanitizeCompanionPublicUrl(published.public_url)
    : null;
  const hasRejectedPublicUrl = published
    ? isRejectedUrlInput(published.public_url, safePublicUrl)
    : false;
  return (
    <>
      {published ? (
        <div
          className={cn(
            "rounded-lg border p-3 text-xs",
            "border-[var(--app-status-success-border)]",
            "bg-[var(--app-status-success-surface)]",
            "text-[var(--app-status-success-text)]",
          )}
          data-testid="garden-companion-published-banner"
          role="status"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold">
              {t(m.gardenCompanionPublishedTitle)}
            </p>
            {safePublicUrl ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  className="h-auto min-h-11 sm:min-h-8"
                  onClick={() => void onCopyUrl(safePublicUrl)}
                  size="compact"
                  tone="secondary"
                >
                  <Icon
                    icon={
                      copyState === "copied"
                        ? CheckmarkCircle02Icon
                        : Copy01Icon
                    }
                    size={13}
                  />
                  <span>
                    {copyState === "copied"
                      ? t(m.gardenCompanionCopiedLink)
                      : copyState === "failed"
                        ? t(m.gardenCopyFailed)
                        : t(m.gardenCompanionCopyLink)}
                  </span>
                </Button>
                <a
                  className={cn(
                    "inline-flex min-h-11 items-center gap-1 rounded-md border",
                    "border-app-border bg-app-surface px-2.5 py-1 font-medium",
                    "text-app-ink hover:bg-app-hover sm:min-h-8",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  )}
                  href={safePublicUrl}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  <Icon icon={LinkSquare02Icon} size={13} />
                  <span>{t(m.gardenCompanionOpenLink)}</span>
                </a>
              </div>
            ) : null}
          </div>
          {safePublicUrl ? (
            <p className="mt-1 opacity-90">
              {t(m.gardenCompanionPublishedHint)}
            </p>
          ) : null}
          {safePublicUrl ? (
            <code
              className={cn(
                "mt-2 block overflow-x-auto rounded border border-current/20",
                "bg-app-surface px-2.5 py-1.5 font-mono text-[11px] text-app-ink",
              )}
            >
              {safePublicUrl}
            </code>
          ) : null}
          {hasRejectedPublicUrl ? (
            <div
              className={cn(
                "mt-2 flex items-start gap-2 rounded-md border px-2.5 py-2",
                "border-[var(--app-status-danger-border)]",
                "bg-[var(--app-status-danger-surface)]",
                "text-[var(--app-status-danger-text)]",
              )}
              data-testid="garden-companion-unsafe-url-notice"
              role="alert"
            >
              <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
              <span>{t(urlM.unsafePublicUrlNotice)}</span>
            </div>
          ) : null}
          <div className="mt-2">
            <CompanionManageLink
              onBeforeNavigate={onClose}
              tenantId={tenantId}
            />
          </div>
        </div>
      ) : null}
      {errorMessage ? (
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs",
            "border-[var(--app-status-danger-border)]",
            "bg-[var(--app-status-danger-surface)]",
            "text-[var(--app-status-danger-text)]",
          )}
          role="alert"
        >
          <span>{errorMessage}</span>
          <CompanionManageLink onBeforeNavigate={onClose} tenantId={tenantId} />
        </div>
      ) : null}
    </>
  );
}

export function CompanionWikiGardenPublishButton({
  disabled,
  state,
}: {
  disabled: boolean;
  state: CompanionWikiGardenPublishState;
}) {
  const t = useT();
  return (
    <Button
      className="h-auto min-h-11 sm:min-h-8"
      disabled={disabled || state.isPending}
      onClick={state.publish}
      size="compact"
      tone="secondary"
    >
      <Icon icon={CloudUploadIcon} size={14} />
      <span>
        {state.isPending
          ? t(m.gardenCompanionPublishing)
          : t(m.gardenCompanionPublishAction)}
      </span>
    </Button>
  );
}
