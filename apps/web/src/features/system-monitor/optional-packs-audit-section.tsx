import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { byteLabel } from "./network-activity";
import { networkMessages as m } from "./network-activity.messages";
import { optionalPacksAuditUxMessages as ux } from "./optional-packs-audit-ux.messages";

export interface OptionalPackPlanView {
  readonly packId: "voice" | "computer-use" | "windows-shell";
  readonly label: string;
  readonly description: string;
  readonly mode: "simple" | "expert";
  readonly required: boolean;
  readonly version: string;
  readonly target: string;
  readonly primaryDomain: string;
  readonly primaryUrl: string;
  readonly mirrorDomains: readonly string[];
  readonly mirrorUrls: readonly string[];
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly format: "tar.zst" | "tar.gz";
  readonly extractTo: string;
  readonly ed25519Verified: boolean;
  readonly publicKeyFingerprint?: string;
  readonly requiresCodesignVerification: boolean;
  readonly codesignTeamId?: string;
}

export interface OptionalPackStatusView {
  readonly id: "voice" | "computer-use" | "windows-shell";
  readonly label: string;
  readonly description: string;
  readonly mode: "simple" | "expert";
  readonly required: boolean;
  readonly state:
    | "not-installed"
    | "downloading"
    | "verifying"
    | "extracting"
    | "installed"
    | "bundled"
    | "error"
    | "unsupported-platform";
  readonly supported: boolean;
  readonly version?: string;
  readonly sizeBytes?: number;
  readonly downloadedBytes?: number;
  readonly sha256?: string;
  readonly extractTo: string;
  readonly installPath?: string;
  readonly sourceDomain?: string;
  readonly sourceUrl?: string;
  readonly sha256Verified?: boolean;
  readonly codesignVerified?: boolean;
  readonly requiresCodesignVerification: boolean;
  readonly codesignTeamId?: string;
  readonly error?: string;
  readonly updatedAt?: string;
}

export interface InstallAuditComponentView {
  readonly id: string;
  readonly label: string;
  readonly mode: string;
  readonly required: boolean;
  readonly version: string;
  readonly url: string;
  readonly domain: string;
  readonly sizeBytes: number;
  readonly expectedSha256: string;
  readonly actualSha256: string;
  readonly sha256Verified: boolean;
  readonly resumedBytes: number;
  readonly durationMs: number;
  readonly extractTo: string;
  readonly status: string;
}

export interface InstallAuditRecordView {
  readonly schema: string;
  readonly installerVersion: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly platform: string;
  readonly installMode: string;
  readonly mirrorMode: string;
  readonly installDir: string;
  readonly status: string;
  readonly error?: string;
  readonly manifest: {
    readonly url: string;
    readonly signatureUrl: string;
    readonly domain: string;
    readonly schema: number;
    readonly version: string;
    readonly channel: string;
    readonly sha256: string;
    readonly ed25519Verified: boolean;
    readonly publicKeyFingerprint: string;
    readonly usesBuiltInKey: boolean;
  };
  readonly components: readonly InstallAuditComponentView[];
  readonly networkEvents: readonly {
    readonly id: string;
    readonly at: number;
    readonly target: string;
    readonly url: string;
    readonly boundary: string;
    readonly source: string;
    readonly kind: string;
    readonly state: string;
    readonly sent: number;
    readonly received: number;
    readonly verified: boolean;
  }[];
}

export interface OptionalPackAuditEventView {
  readonly id: string;
  readonly at: number;
  readonly packId: string;
  readonly label: string;
  readonly version: string;
  readonly url: string;
  readonly domain: string;
  readonly boundary: string;
  readonly sizeBytes: number;
  readonly receivedBytes: number;
  readonly resumedBytes: number;
  readonly expectedSha256: string;
  readonly actualSha256?: string;
  readonly sha256Verified: boolean;
  readonly codesignVerified?: boolean;
  readonly durationMs: number;
  readonly status: "completed" | "failed" | "cancelled";
  readonly error?: string;
}

export interface OptionalPacksSnapshotView {
  readonly profile: "slim" | "offline-full";
  readonly target: string;
  readonly packs: readonly OptionalPackStatusView[];
  readonly installAudit: InstallAuditRecordView | null;
  readonly downloadHistory: readonly OptionalPackAuditEventView[];
}

interface DesktopOptionalPacksWindow {
  lingerDesktop?: {
    optionalPacks?: {
      getSnapshot?: () => Promise<OptionalPacksSnapshotView | null>;
      previewInstall?: (
        packId: "voice" | "computer-use" | "windows-shell",
      ) => Promise<OptionalPackPlanView | null>;
      install?: (
        packId: "voice" | "computer-use" | "windows-shell",
        confirmed: boolean,
      ) => Promise<OptionalPackStatusView>;
      cancel?: (
        packId: "voice" | "computer-use" | "windows-shell",
      ) => Promise<boolean>;
    };
  };
}

function shortDigest(hex: string | undefined): string {
  if (!hex) return "—";
  return hex.length > 16 ? `${hex.slice(0, 16)}…` : hex;
}

function packStateLabel(state: OptionalPackStatusView["state"]) {
  switch (state) {
    case "installed":
      return m.packStateInstalled;
    case "bundled":
      return m.packStateBundled;
    case "downloading":
      return m.packStateDownloading;
    case "verifying":
      return m.packStateVerifying;
    case "extracting":
      return m.packStateExtracting;
    case "error":
      return m.packStateError;
    case "unsupported-platform":
      return m.packStateUnsupported;
    default:
      return m.packStateNotInstalled;
  }
}

function localizedPackLabel(
  packId: string | undefined,
  fallback: string,
  t: Translate,
): string {
  switch (packId) {
    case "voice":
      return t(m.packVoiceLabel);
    case "computer-use":
      return t(m.packComputerUseLabel);
    case "windows-shell":
      return t(m.packWindowsShellLabel);
    default:
      return fallback;
  }
}

function localizedPackDescription(
  packId: string | undefined,
  fallback: string,
  t: Translate,
): string {
  switch (packId) {
    case "voice":
      return t(m.packVoiceDescription);
    case "computer-use":
      return t(m.packComputerUseDescription);
    case "windows-shell":
      return t(m.packWindowsShellDescription);
    default:
      return fallback;
  }
}

export function formatOptionalPackDuration(
  durationMs: number,
  t: Translate,
): string {
  const safeDurationMs =
    Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  const roundedMs = Math.round(safeDurationMs);
  if (roundedMs < 1000) {
    return t(ux.durationMilliseconds, { ms: roundedMs });
  }

  const tenthsOfSeconds = Math.round(safeDurationMs / 100);
  if (tenthsOfSeconds < 600) {
    return t(ux.durationSeconds, { seconds: String(tenthsOfSeconds / 10) });
  }

  const roundedSeconds = Math.round(safeDurationMs / 1000);
  if (roundedSeconds < 3_600) {
    const minutes = Math.floor(roundedSeconds / 60);
    const seconds = roundedSeconds % 60;
    return seconds === 0
      ? t(ux.durationMinutes, { minutes })
      : t(ux.durationMinutesSeconds, { minutes, seconds });
  }

  const roundedMinutes = Math.round(roundedSeconds / 60);
  const hours = Math.floor(roundedMinutes / 60);
  const minutes = roundedMinutes % 60;
  return minutes === 0
    ? t(ux.durationHours, { hours })
    : t(ux.durationHoursMinutes, { hours, minutes });
}

function localizedInstallMode(
  mode: string | undefined,
  t: Translate,
): string | null {
  const normalized = typeof mode === "string" ? mode.trim().toLowerCase() : "";
  if (!normalized) return null;
  if (normalized === "simple") return t(m.installModeSimple);
  if (normalized === "expert") return t(m.installModeExpert);
  return mode!.trim();
}

function localizedInstallAuditStatus(
  status: string | undefined,
  t: Translate,
): { readonly label: string; readonly failed: boolean } | null {
  const normalized =
    typeof status === "string" ? status.trim().toLowerCase() : "";
  if (!normalized) return null;
  switch (normalized) {
    case "succeeded":
    case "completed":
    case "installed":
      return { failed: false, label: t(m.auditStatusSucceeded) };
    case "signature_failed":
      return { failed: true, label: t(m.auditStatusSignatureFailed) };
    case "failed":
    case "error":
      return { failed: true, label: t(m.auditStatusFailed) };
    case "cancelled":
    case "canceled":
      return { failed: true, label: t(m.auditStatusCancelled) };
    case "in_progress":
    case "running":
      return { failed: false, label: t(m.auditStatusInProgress) };
    default:
      return { failed: false, label: status!.trim() };
  }
}

export function OptionalPacksAuditSection({ local }: { local: boolean }) {
  const t = useT();
  const queryClient = useQueryClient();
  const bridge = (window as DesktopOptionalPacksWindow).lingerDesktop
    ?.optionalPacks;
  const [previewPlan, setPreviewPlan] = useState<OptionalPackPlanView | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const previewInFlightRef = useRef(false);
  const installInFlightRef = useRef(false);
  const cancelInFlightRef = useRef(false);

  const snapshotQuery = useQuery({
    queryKey: ["optional-packs-audit", local],
    enabled: local && Boolean(bridge?.getSnapshot),
    refetchInterval: 2000,
    refetchIntervalInBackground: false,
    retry: false,
    queryFn: async () => (await bridge?.getSnapshot?.()) ?? null,
  });

  const previewMutation = useMutation({
    mutationFn: async (packId: "voice" | "computer-use" | "windows-shell") => {
      setActionError(null);
      return (await bridge?.previewInstall?.(packId)) ?? null;
    },
    onSuccess: (plan) => {
      if (!plan) {
        setActionError(t(m.packPlanUnavailable));
      }
      setPreviewPlan(plan);
    },
    onError: (err: unknown) => {
      setActionError(err instanceof Error ? err.message : String(err));
    },
    onSettled: () => {
      previewInFlightRef.current = false;
    },
  });

  const installMutation = useMutation({
    mutationFn: async (packId: "voice" | "computer-use" | "windows-shell") => {
      setActionError(null);
      if (!bridge?.install) throw new Error(t(m.packPlanUnavailable));
      return bridge.install(packId, true);
    },
    onSuccess: (_result, packId) => {
      setPreviewPlan((current) =>
        current?.packId === packId ? null : current,
      );
      void queryClient.invalidateQueries({
        queryKey: ["optional-packs-audit"],
      });
    },
    onError: (err: unknown) => {
      setActionError(err instanceof Error ? err.message : String(err));
    },
    onSettled: () => {
      installInFlightRef.current = false;
    },
  });

  const cancelMutation = useMutation({
    mutationFn: async (packId: "voice" | "computer-use" | "windows-shell") =>
      Boolean(await bridge?.cancel?.(packId)),
    onSettled: () => {
      cancelInFlightRef.current = false;
      void queryClient.invalidateQueries({
        queryKey: ["optional-packs-audit"],
      });
    },
  });

  function handlePreviewInstall(
    packId: "voice" | "computer-use" | "windows-shell",
  ) {
    if (previewInFlightRef.current || previewMutation.isPending) {
      return;
    }
    previewInFlightRef.current = true;
    try {
      previewMutation.mutate(packId);
    } catch (err) {
      previewInFlightRef.current = false;
      throw err;
    }
  }

  function handleInstallPack(
    packId: "voice" | "computer-use" | "windows-shell",
  ) {
    if (installInFlightRef.current || installMutation.isPending) {
      return;
    }
    installInFlightRef.current = true;
    try {
      installMutation.mutate(packId);
    } catch (err) {
      installInFlightRef.current = false;
      throw err;
    }
  }

  function handleCancelPack(
    packId: "voice" | "computer-use" | "windows-shell",
  ) {
    if (cancelInFlightRef.current || cancelMutation.isPending) {
      return;
    }
    cancelInFlightRef.current = true;
    try {
      cancelMutation.mutate(packId);
    } catch (err) {
      cancelInFlightRef.current = false;
      throw err;
    }
  }

  if (!local || !bridge?.getSnapshot) return null;
  const snapshot = snapshotQuery.data;
  if (!snapshot) return null;

  const visiblePacks = Array.isArray(snapshot.packs)
    ? snapshot.packs.filter((pack) => Boolean(pack && pack.supported))
    : [];
  const audit = snapshot.installAudit;
  const history = Array.isArray(snapshot.downloadHistory)
    ? [...snapshot.downloadHistory].reverse()
    : [];
  const auditComponents = Array.isArray(audit?.components)
    ? audit.components
    : [];
  const auditModeLabel = localizedInstallMode(audit?.installMode, t);
  const auditStatusInfo = localizedInstallAuditStatus(audit?.status, t);
  const auditVersion =
    typeof audit?.manifest?.version === "string"
      ? audit.manifest.version.trim()
      : "";
  const auditDomain =
    typeof audit?.manifest?.domain === "string"
      ? audit.manifest.domain.trim()
      : "";
  const auditFingerprint =
    typeof audit?.manifest?.publicKeyFingerprint === "string"
      ? audit.manifest.publicKeyFingerprint.trim()
      : "";
  const auditHeaderParts = [
    auditModeLabel,
    auditVersion ? `v${auditVersion}` : null,
    audit?.manifest?.ed25519Verified
      ? t(m.packEd25519Verified)
      : (auditStatusInfo?.label ?? t(m.packVerificationUnverified)),
  ].filter((part): part is string => Boolean(part));
  const auditDetailParts = [
    auditDomain || null,
    auditFingerprint
      ? t(m.auditFingerprintLabel, { fp: shortDigest(auditFingerprint) })
      : null,
  ].filter((part): part is string => Boolean(part));
  const auditErrorText =
    typeof audit?.error === "string" ? audit.error.trim() : "";

  return (
    <section
      className="space-y-3 rounded-xl border border-border bg-card p-4"
      data-testid="optional-packs-audit"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium">{t(m.installAuditTitle)}</h2>
          <p className="text-muted-foreground">{t(m.installAuditSubtitle)}</p>
        </div>
        <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 font-medium">
          {snapshot.profile === "offline-full"
            ? t(m.profileOfflineFull)
            : t(m.profileSlim)}{" "}
          · {snapshot.target}
        </span>
      </div>

      {actionError && (
        <p
          role="alert"
          className="rounded-lg bg-destructive/10 p-2 text-destructive"
        >
          {actionError}
        </p>
      )}

      {previewPlan && (
        <div
          className="space-y-2 rounded-lg border border-border bg-muted/40 p-3"
          data-testid="pack-install-preview"
        >
          <div className="font-medium">
            {t(m.packConfirmHeading, {
              label: localizedPackLabel(
                previewPlan.packId,
                previewPlan.label,
                t,
              ),
            })}
          </div>
          <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <dt className="text-muted-foreground">{t(m.packSourceDomain)}</dt>
              <dd className="font-mono break-all">
                {previewPlan.primaryDomain}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t(m.packVersionSize)}</dt>
              <dd className="tabular-nums">
                v{previewPlan.version} · {byteLabel(previewPlan.sizeBytes)}
              </dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-muted-foreground">{t(m.packSourceUrl)}</dt>
              <dd className="font-mono break-all">{previewPlan.primaryUrl}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t(m.packChecksum)}</dt>
              <dd className="font-mono">{shortDigest(previewPlan.sha256)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t(m.packVerification)}</dt>
              <dd>
                {previewPlan.ed25519Verified
                  ? t(m.packEd25519Verified)
                  : t(m.unknown)}
                {previewPlan.requiresCodesignVerification &&
                  previewPlan.codesignTeamId &&
                  ` · ${t(m.packCodesignTeam, { teamId: previewPlan.codesignTeamId })}`}
              </dd>
            </div>
          </dl>
          <div className="flex flex-wrap gap-2 pt-1">
            <Button
              size="compact"
              tone="primary"
              data-voice-risk="never"
              disabled={installMutation.isPending}
              onClick={() => handleInstallPack(previewPlan.packId)}
            >
              {t(m.packConfirmDownload)}
            </Button>
            <Button
              size="compact"
              tone="secondary"
              data-voice-close=""
              onClick={() => setPreviewPlan(null)}
            >
              {t(m.packCancelAction)}
            </Button>
          </div>
        </div>
      )}

      <div className="divide-y divide-border rounded-lg border border-border">
        {visiblePacks.map((pack) => {
          const busy =
            pack.state === "downloading" ||
            pack.state === "verifying" ||
            pack.state === "extracting";
          const packName = localizedPackLabel(pack.id, pack.label, t);
          return (
            <div
              key={pack.id}
              className="flex flex-wrap items-center justify-between gap-2 p-2.5"
              data-testid={`optional-pack-${pack.id}`}
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{packName}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[11px]">
                    {t(packStateLabel(pack.state))}
                  </span>
                  {pack.sha256Verified && (
                    <span className="text-[11px] text-muted-foreground">
                      {t(m.packSha256Ok)}
                    </span>
                  )}
                  {pack.codesignVerified && pack.codesignTeamId && (
                    <span className="text-[11px] text-muted-foreground">
                      {t(m.packCodesignTeam, { teamId: pack.codesignTeamId })}
                    </span>
                  )}
                </div>
                <p className="text-muted-foreground">
                  {localizedPackDescription(pack.id, pack.description, t)}
                </p>
                {pack.sourceDomain && (
                  <p className="font-mono text-[11px] text-muted-foreground">
                    {pack.sourceDomain}
                    {pack.sizeBytes ? ` · ${byteLabel(pack.sizeBytes)}` : ""}
                    {pack.version ? ` · v${pack.version}` : ""}
                  </p>
                )}
                {pack.error && (
                  <p className="text-[11px] text-destructive">{pack.error}</p>
                )}
              </div>
              <div className="shrink-0">
                {(pack.state === "not-installed" || pack.state === "error") &&
                  bridge.previewInstall && (
                    <Button
                      size="compact"
                      tone="secondary"
                      data-voice-risk="never"
                      aria-label={t(ux.reviewInstallAria, { packName })}
                      disabled={previewMutation.isPending}
                      onClick={() => handlePreviewInstall(pack.id)}
                    >
                      {t(m.packReviewInstall)}
                    </Button>
                  )}
                {busy && bridge.cancel && (
                  <Button
                    size="compact"
                    tone="ghost"
                    data-voice-risk="never"
                    aria-label={t(ux.cancelInstallAria, { packName })}
                    disabled={cancelMutation.isPending}
                    onClick={() => handleCancelPack(pack.id)}
                  >
                    {t(m.packCancelAction)}
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {history.length > 0 && (
        <div className="space-y-1.5" data-testid="pack-download-history">
          <h3 className="font-medium">{t(m.packHistoryHeading)}</h3>
          <div className="divide-y divide-border rounded-lg border border-border">
            {history.slice(0, 10).map((entry) => (
              <div
                key={entry.id}
                className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2"
              >
                <div className="min-w-0">
                  <span className="font-medium">
                    {localizedPackLabel(entry.packId, entry.label, t)}
                  </span>{" "}
                  <span className="font-mono text-muted-foreground">
                    {entry.domain}
                  </span>{" "}
                  <span className="text-muted-foreground">
                    · v{entry.version} · {byteLabel(entry.receivedBytes)}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                  <span>
                    {entry.sha256Verified
                      ? t(m.packSha256Ok)
                      : t(m.packSha256Failed)}
                  </span>
                  <span className="tabular-nums">
                    {formatOptionalPackDuration(entry.durationMs, t)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {audit && (
        <div
          className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
          data-testid="web-installer-audit"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-medium">{t(m.webInstallerAuditHeading)}</h3>
            {auditHeaderParts.length > 0 ? (
              <span className="text-muted-foreground">
                {auditHeaderParts.join(" · ")}
              </span>
            ) : null}
          </div>
          {auditDetailParts.length > 0 ? (
            <p className="font-mono text-[11px] text-muted-foreground break-all">
              {auditDetailParts.join(" · ")}
            </p>
          ) : null}
          {auditStatusInfo?.failed || auditErrorText ? (
            <p
              className="text-[11px] text-destructive"
              data-testid="web-installer-audit-status"
              role="status"
            >
              {auditStatusInfo?.failed && auditErrorText
                ? `${auditStatusInfo.label}: ${auditErrorText}`
                : auditErrorText || auditStatusInfo?.label}
            </p>
          ) : null}
          {auditComponents.length > 0 && (
            <ul className="divide-y divide-border rounded border border-border bg-card">
              {auditComponents.map((comp) => (
                <li
                  key={`${comp.id}-${comp.expectedSha256}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5"
                >
                  <span>
                    <span className="font-medium">{comp.label}</span>{" "}
                    <span className="font-mono text-muted-foreground">
                      ({comp.domain})
                    </span>
                  </span>
                  <span className="tabular-nums text-muted-foreground">
                    {byteLabel(comp.sizeBytes)} ·{" "}
                    {comp.sha256Verified
                      ? t(m.packSha256Ok)
                      : t(m.packSha256Failed)}{" "}
                    · {shortDigest(comp.actualSha256 || comp.expectedSha256)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
