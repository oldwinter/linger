import {
  Activity01Icon,
  Shield01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";

import {
  desktopOnboardingLx,
  invokeBridge,
  type DesktopOnboardingLxInstallAudit,
} from "@/app/desktop-shell";
import { Icon } from "@/components/ui/icon";
import { useAirgap } from "@/features/airgap/airgap-context";
import { useOptionalOnboardingLx } from "@/features/onboarding-lx/bridge";
import { onboardingLxMessages as trustMessages } from "@/features/onboarding-lx/onboarding-lx.messages";
import { ComposerActionReceiptVisibility } from "@/features/rooms/chat/action-receipt/action-receipt-visibility-control";
import { modeMessages } from "@/features/rooms/interface-mode/mode.messages";
import type { ActivityEvent } from "@/features/teamhub/network-observation";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  backgroundJob,
  byteLabel,
  inTurn,
  offDevice,
  requests,
  sentLabel,
  totals,
  useActivity,
  type Selection,
} from "./network-activity";
import { Approval, label, Transfer } from "./network-activity-shared";
import { networkMessages as m } from "./network-activity.messages";

const IDLE_PENDING_SAFETY_POLL_MS = 15_000;

function findLastOffDevice(
  events: readonly ActivityEvent[],
): ActivityEvent | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event && offDevice(event)) return event;
  }
  return undefined;
}

export default function ComposerNetwork({
  client,
  hideWhenIdle = false,
  tenantId,
  room,
  turn,
  model,
  localInference,
}: Selection & {
  client: TeamHubClient;
  hideWhenIdle?: boolean;
  tenantId: string;
  model?: string;
  localInference?: boolean;
}) {
  const t = useT();
  const airgap = useAirgap();
  const onboarding = useOptionalOnboardingLx();
  const toggle = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [isOffline, setIsOffline] = useState(
    () => typeof navigator !== "undefined" && navigator.onLine === false,
  );
  const [standaloneAudit, setStandaloneAudit] =
    useState<DesktopOnboardingLxInstallAudit | null>(null);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);
  const id = useId();
  const selection = { room, turn };
  const activity = useActivity(client, tenantId, {
    pollIntervalMs: (snapshot) => {
      if (open || Boolean(turn)) return 1000;
      const pendingApprovals = Array.isArray(snapshot?.server?.pending)
        ? snapshot.server.pending
        : [];
      if (pendingApprovals.length > 0) return 1000;
      return IDLE_PENDING_SAFETY_POLL_MS;
    },
  });
  const { data } = activity.query;
  const events = Array.isArray(data?.events) ? data.events : [];
  const current = events.filter((e) => inTurn(e, selection));
  const background = events.filter(backgroundJob);
  const outside = totals(current.filter(offDevice));
  const sent = sentLabel(outside);
  const pendingList = Array.isArray(data?.server?.pending)
    ? data.server.pending
    : [];
  const pending = pendingList.find((e) => !e.room || e.room === room);
  const otherPending = pendingList.find((e) => e.room && e.room !== room);
  const path =
    "/t/" + encodeURIComponent(tenantId) + "/settings/system?tab=network";
  const latestOffDevice = findLastOffDevice(current);
  const observedAt = activity.observedAt || Date.now();
  const recentOffDevice =
    latestOffDevice && data && latestOffDevice.at > observedAt - 2500
      ? latestOffDevice
      : undefined;
  const recent = Boolean(recentOffDevice);
  // Model placement cannot attest to searches, tools or unobserved hops.
  const localModel = localInference && !outside.up && !pending && !recent;
  const viaProxy = current.some((e) => e.boundary === "proxy");
  const coverage = !activity.local
    ? m.remote
    : data?.interrupted || activity.query.isError
      ? m.interrupted
      : m.partial;

  // Fallback when ComposerNetwork mounts outside OnboardingLxProvider (e.g. unit tests).
  useEffect(() => {
    if (onboarding) return;
    const api = desktopOnboardingLx();
    if (!api) return;
    let active = true;
    void invokeBridge(() => api.getState())
      .then((state) => {
        if (!active) return;
        const audit = state?.radar?.installAudit;
        setStandaloneAudit(audit && typeof audit === "object" ? audit : null);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [onboarding]);

  const rawInstallAudit =
    onboarding?.desktopState?.radar?.installAudit ?? standaloneAudit;
  const installAudit =
    rawInstallAudit && typeof rawInstallAudit === "object"
      ? rawInstallAudit
      : null;

  const status = pending
    ? t(m.waiting)
    : recentOffDevice
      ? t(m.via, {
          source: t(label(recentOffDevice.kind)),
          destination: t(label(recentOffDevice.boundary)),
        })
      : coverage !== m.partial
        ? t(coverage)
        : outside.up
          ? t(m.turnSent, { amount: sent })
          : viaProxy
            ? t(m.nextHop)
            : localModel
              ? t(m.localModel)
              : t(coverage);

  const activelySearching = Boolean(
    recentOffDevice &&
    (recentOffDevice.kind === "search" || recentOffDevice.kind === "web"),
  );
  const hasNetworkAlert = Boolean(
    isOffline ||
    activelySearching ||
    pending ||
    otherPending ||
    activity.query.isError ||
    data?.interrupted ||
    airgap.enabled ||
    airgap.blockedCount > 0 ||
    open,
  );
  if (hideWhenIdle && !hasNetworkAlert) {
    return null;
  }

  return (
    <div className="relative flex min-w-0 items-center">
      {otherPending && (
        <Link
          data-approval-pending=""
          className="text-xs text-app-warning"
          to={path}
        >
          {t(modeMessages.networkPending)}
        </Link>
      )}
      <button
        data-approval-pending={pending ? "" : undefined}
        data-testid="composer-network-trigger"
        type="button"
        ref={toggle}
        aria-label={t(m.open)}
        aria-describedby={id + "-status"}
        aria-expanded={open}
        aria-controls={id}
        popoverTarget={id}
        title={status}
        className="inline-flex h-7 min-w-7 items-center justify-center gap-1.5 rounded-lg px-1 text-xs text-muted-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Icon icon={Activity01Icon} size={15} />
        <span
          id={id + "-status"}
          className={cn(
            "truncate",
            localModel ? "max-w-40" : "hidden max-w-28 md:block",
          )}
        >
          {status}
        </span>
      </button>
      <div
        id={id}
        popover="auto"
        role="dialog"
        aria-label={t(m.title)}
        onToggle={(event) => {
          const shown = event.currentTarget.matches(":popover-open");
          setOpen(shown);
          if (shown && toggle.current) {
            const box = toggle.current.getBoundingClientRect();
            event.currentTarget.style.left =
              Math.max(
                12,
                Math.min(
                  innerWidth - event.currentTarget.offsetWidth - 12,
                  box.left,
                ),
              ) + "px";
            event.currentTarget.style.bottom =
              Math.max(12, innerHeight - box.top + 6) + "px";
          }
        }}
        className="fixed inset-auto m-0 max-h-[70dvh] w-80 max-w-[calc(100vw-24px)] space-y-3 overflow-auto rounded-xl border border-border bg-popover p-4 text-xs text-foreground shadow-lg"
      >
        <div className="flex justify-between gap-2">
          <strong>{t(m.title)}</strong>
          <span className="text-muted-foreground">{t(coverage)}</span>
        </div>
        <p className="text-muted-foreground">{t(modeMessages.network)}</p>
        {pending && <Approval activity={activity} request={pending} />}
        {activity.control.isError && <p role="alert">{t(m.failedAction)}</p>}
        <Link
          className="block rounded-lg bg-muted/50 p-2 hover:bg-muted"
          to={path}
          state={{ ...selection, turnOnly: true }}
        >
          <div className="flex justify-between gap-2">
            <strong>{t(m.turn)}</strong>
            <span className="truncate">{model}</span>
          </div>
          <div className="mt-1">
            {outside.up
              ? t(m.turnSent, { amount: sent })
              : viaProxy
                ? t(m.nextHop)
                : t(coverage)}
          </div>
          {requests(current)
            .slice(0, 3)
            .map((e) => (
              <p key={e.id}>
                {t(m.via, {
                  source: t(label(e.kind)),
                  destination: t(label(e.boundary)),
                })}
              </p>
            ))}
          <div className="mt-2 font-medium">{t(m.view)} →</div>
        </Link>
        {installAudit ? (
          <div
            className="rounded-lg border border-border bg-app-status-success-surface p-2.5"
            data-testid="composer-network-install-audit"
            style={{ borderColor: "var(--app-status-success-border)" }}
          >
            <div className="flex items-center justify-between gap-2 font-medium text-foreground">
              <span className="inline-flex items-center gap-1.5">
                <Icon
                  className="text-app-success"
                  icon={Shield01Icon}
                  size={13}
                />
                {t(trustMessages.installAuditTitle)}
              </span>
              {installAudit.installerVersion ? (
                <span className="text-[11px] font-normal text-muted-foreground">
                  {t(trustMessages.installAuditVersion, {
                    version: installAudit.installerVersion,
                  })}
                </span>
              ) : null}
            </div>
            {installAudit.verified ? (
              <div className="mt-1 inline-flex items-center gap-1 font-medium text-app-success">
                <Icon icon={Tick02Icon} size={12} />
                <span>{t(trustMessages.installAuditVerified)}</span>
              </div>
            ) : null}
            <p className="mt-1 text-muted-foreground">
              {t(trustMessages.installAuditSummary, {
                verified: installAudit.verifiedComponentCount,
                total: installAudit.componentCount,
                size: byteLabel(installAudit.totalBytesReceived),
              })}
            </p>
            {Array.isArray(installAudit.domains) &&
            installAudit.domains.length > 0 ? (
              <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                {t(trustMessages.installAuditDomains, {
                  domains: installAudit.domains.join(", "),
                })}
              </p>
            ) : null}
          </div>
        ) : null}
        <Link className="block hover:underline" to={path} state={selection}>
          <div className="flex justify-between gap-2">
            {t(m.background)}
            <Transfer {...totals(background)} />
          </div>
          <div className="mt-2">{t(m.viewAll)} →</div>
        </Link>
        <ComposerActionReceiptVisibility />
      </div>
    </div>
  );
}
