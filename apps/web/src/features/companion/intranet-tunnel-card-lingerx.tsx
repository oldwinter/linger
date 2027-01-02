// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.
import { Shield01Icon } from "@hugeicons/core-free-icons";
import {
  checkTunnelList,
  type IntranetTunnelBridge,
  type IntranetTunnelSettings,
  type TunnelResult,
} from "@linger/service-kit/intranet-tunnel";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { isPlainRecord, safeStringArray } from "@/lib/payload-records";

import { invalidateCompanionQueries } from "./companion-queries";
import { CompanionCard, CompanionWarningCallout } from "./companion-ui";
import { intranetTunnelMessages as m } from "./intranet-tunnel.messages";

function desktopBridge() {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { intranetTunnel?: IntranetTunnelBridge } }
  ).lingerDesktop?.intranetTunnel;
  if (
    !candidate ||
    typeof candidate.get !== "function" ||
    typeof candidate.set !== "function"
  ) {
    return undefined;
  }
  return candidate;
}

type Failure = Extract<TunnelResult, { ok: false }>["reason"];

function normalizeTunnelSettings(
  value: unknown,
): IntranetTunnelSettings | undefined {
  if (!isPlainRecord(value)) return undefined;
  return {
    allowlist: safeStringArray(value.allowlist),
    enabled: value.enabled === true,
  };
}

function failureMessage(reason: unknown) {
  if (typeof reason !== "string") return m.unavailable;
  switch (reason) {
    case "invalid":
      return m.invalid;
    case "privateOnly":
      return m.privateOnly;
    case "blockedPort":
    case "unsafePort":
      return m.unsafePort;
    case "duplicate":
      return m.duplicate;
    case "full":
      return m.full;
    case "airgap":
      return m.airgap;
    case "unavailable":
    default:
      return m.unavailable;
  }
}

export function IntranetTunnelCard({
  localClient,
  enabled,
  tenantId,
  airGapped,
}: {
  localClient: boolean;
  enabled: boolean;
  tenantId: string;
  airGapped: boolean;
}) {
  const t = useT();
  const inputId = useId();
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState<unknown>();
  const writePendingRef = useRef(false);
  const bridge = localClient ? desktopBridge() : undefined;
  const queryClient = useQueryClient();
  const key = ["teamhub", tenantId, "intranet-tunnel"] as const;
  const policy = useQuery({
    queryKey: key,
    queryFn: async () =>
      bridge?.get() ?? ({ ok: false, reason: "hostOnly" } as const),
    enabled: Boolean(bridge),
    gcTime: 0,
    retry: false,
  });
  const settings =
    bridge && isPlainRecord(policy.data) && policy.data.ok === true
      ? normalizeTunnelSettings(policy.data.settings)
      : undefined;
  const checked = settings?.enabled ?? enabled;
  const loading = Boolean(bridge && policy.isPending);
  const write = useMutation({
    mutationFn: async (next: IntranetTunnelSettings) => {
      if (!bridge || !settings) throw new Error("Host unavailable");
      return bridge.set(next);
    },
    onSuccess: (result) => {
      if (!isPlainRecord(result) || result.ok !== true) {
        const reason = isPlainRecord(result) ? result.reason : undefined;
        setProblem(reason ?? ("unavailable" satisfies Failure));
        void policy.refetch();
        return;
      }
      const nextSettings = normalizeTunnelSettings(result.settings);
      if (!nextSettings) {
        setProblem("unavailable" satisfies Failure);
        void policy.refetch();
        return;
      }
      queryClient.setQueryData(key, { ok: true, settings: nextSettings });
      void invalidateCompanionQueries(queryClient, tenantId);
      setProblem(undefined);
      setDraft("");
    },
    onError: () => {
      setProblem("unavailable" satisfies Failure);
      void policy.refetch();
    },
    onSettled: () => {
      writePendingRef.current = false;
    },
  });
  const disabled = !settings || write.isPending || policy.isFetching;
  function commitSettings(next: IntranetTunnelSettings) {
    if (writePendingRef.current || disabled) return;
    writePendingRef.current = true;
    write.mutate(next);
  }
  function add() {
    if (!settings || disabled || writePendingRef.current) return;
    const entries = [...settings.allowlist, draft.trim()];
    const issue = checkTunnelList(entries);
    if (issue) {
      setProblem(issue);
      return;
    }
    commitSettings({ ...settings, allowlist: entries });
  }
  const failure: unknown =
    problem ??
    (policy.isError
      ? "unavailable"
      : bridge &&
          policy.data !== undefined &&
          (!isPlainRecord(policy.data) || policy.data.ok !== true)
        ? ((isPlainRecord(policy.data) ? policy.data.reason : undefined) ??
          "unavailable")
        : undefined);
  return (
    <CompanionCard
      data-testid="intranet-tunnel"
      divided={false}
      className="min-w-0 space-y-3 px-4 py-4"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="flex items-center gap-2 text-sm font-medium text-foreground">
            <Icon icon={Shield01Icon} size={17} />
            {t(m.title)}
          </h3>
          <StatusPill tone={checked ? "success" : "neutral"}>
            {loading ? t(m.loading) : checked ? t(m.on) : t(m.off)}
          </StatusPill>
        </div>
        <input
          type="checkbox"
          role="switch"
          aria-label={t(m.title)}
          aria-checked={checked}
          className="agent-connector-switch shrink-0"
          checked={checked}
          disabled={disabled || (airGapped && !checked)}
          onChange={(e) => {
            if (settings)
              commitSettings({ ...settings, enabled: e.target.checked });
          }}
        />
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        {t(m.description)}
      </p>
      {airGapped ? (
        <CompanionWarningCallout>{t(m.airgap)}</CompanionWarningCallout>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="mr-1 text-muted-foreground">{t(m.ports)}</span>
        {["80", "443", "3000", "5173", "8000-9999"].map((port) => (
          <span
            key={port}
            className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono tabular-nums"
          >
            {port}
          </span>
        ))}
      </div>
      {settings ? (
        <div className="space-y-2 border-t border-border pt-3">
          <label htmlFor={inputId} className="block text-xs font-medium">
            {t(m.extra)}
          </label>
          {settings.allowlist.map((entry) => (
            <div
              key={entry}
              className="flex min-w-0 items-center justify-between gap-2 rounded-lg bg-muted/40 py-1 pl-3 pr-1"
            >
              <span className="min-w-0 font-mono text-xs [overflow-wrap:anywhere]">
                {entry}
              </span>
              <Button
                data-voice-risk="never"
                size="compact"
                tone="ghost"
                disabled={disabled}
                onClick={() => {
                  commitSettings({
                    ...settings,
                    allowlist: settings.allowlist.filter(
                      (value) => value !== entry,
                    ),
                  });
                }}
              >
                {t(m.remove)}
              </Button>
            </div>
          ))}
          <form
            className="flex min-w-0 items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              add();
            }}
          >
            <input
              id={inputId}
              className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-app-surface px-3 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              disabled={disabled}
              aria-invalid={Boolean(problem)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={t(m.placeholder)}
              value={draft}
              maxLength={259}
              onChange={(e) => {
                setDraft(e.target.value);
                setProblem(undefined);
              }}
            />
            <Button
              type="submit"
              tone="primary"
              disabled={disabled || !draft.trim()}
            >
              {t(m.add)}
            </Button>
          </form>
        </div>
      ) : !loading && (failure === undefined || failure === "hostOnly") ? (
        <CompanionWarningCallout>{t(m.hostOnly)}</CompanionWarningCallout>
      ) : null}
      {failure !== undefined && failure !== "hostOnly" ? (
        <p className="text-xs text-app-danger" role="alert">
          {t(failureMessage(failure))}
        </p>
      ) : null}
    </CompanionCard>
  );
}
