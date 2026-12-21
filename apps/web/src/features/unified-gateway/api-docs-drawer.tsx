import {
  Copy01Icon,
  Tick02Icon,
  ViewIcon,
  ViewOffSlashIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";

import type { DesktopUnifiedGatewayStatus } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { showToast } from "@/components/ui/toast-store";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  buildGatewayClientPresets,
  PLACEHOLDER_API_KEY,
  type GatewayClientPresetId,
} from "./client-presets";
import { unifiedGatewayMessages as m } from "./unified-gateway.messages";

export interface ApiDocsDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly status: DesktopUnifiedGatewayStatus;
  readonly defaultModelId: string;
  readonly onFetchSecret: () => Promise<string | null>;
}

export function ApiDocsDrawer({
  open,
  onClose,
  status,
  defaultModelId,
  onFetchSecret,
}: ApiDocsDrawerProps) {
  const t = useT();
  const [activePreset, setActivePreset] =
    useState<GatewayClientPresetId>("claude-code");
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [loadingKey, setLoadingKey] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!open) {
      setRevealedKey(null);
      setCopiedId(null);
    }
  }, [open]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const effectivePort = status.boundPort ?? status.port;
  const presets = useMemo(
    () =>
      buildGatewayClientPresets({
        port: effectivePort,
        modelId: defaultModelId,
        apiKey: revealedKey ?? PLACEHOLDER_API_KEY,
      }),
    [effectivePort, defaultModelId, revealedKey],
  );
  const selectedPreset =
    presets.find((item) => item.id === activePreset) ?? presets[0]!;

  async function copyText(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedId(null), 1800);
    } catch {
      showToast({ message: t(m.copyFailedToast), tone: "danger" });
    }
  }

  async function toggleRevealKey() {
    if (revealedKey !== null) {
      setRevealedKey(null);
      return;
    }
    setLoadingKey(true);
    try {
      const secret = await onFetchSecret();
      if (secret) {
        setRevealedKey(secret);
      }
    } finally {
      setLoadingKey(false);
    }
  }

  const endpointRows = [
    { id: "models", method: "GET", url: status.endpoints.models },
    { id: "chat", method: "POST", url: status.endpoints.openaiChat },
    { id: "responses", method: "POST", url: status.endpoints.openaiResponses },
    {
      id: "anthropic",
      method: "POST",
      url: status.endpoints.anthropicMessages,
    },
  ];

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(m.docsDialogDescription, { port: String(effectivePort) })}
      onClose={onClose}
      open={open}
      size="lg"
      title={t(m.docsDialogTitle)}
    >
      <div
        className="flex flex-col gap-5 px-5 py-4"
        data-testid="unified-gateway-docs-dialog"
      >
        <div className="space-y-2">
          <h3 className="text-xs font-medium text-muted-foreground">
            {t(m.docsEndpointsHeading)}
          </h3>
          <div className="divide-y divide-border/70 rounded-xl border border-border bg-muted/25">
            {endpointRows.map((row) => (
              <div
                className="flex items-center gap-2.5 px-3 py-2 text-xs"
                key={row.id}
              >
                <span className="w-11 shrink-0 rounded bg-muted px-1.5 py-0.5 text-center font-mono text-[10px] font-semibold text-foreground/80">
                  {row.method}
                </span>
                <code
                  className="min-w-0 flex-1 truncate font-mono text-xs text-foreground"
                  title={row.url}
                >
                  {row.url}
                </code>
                <Button
                  aria-label={`${t(m.copyAction)} ${row.url}`}
                  onClick={() => void copyText(row.id, row.url)}
                  size="compactIcon"
                  tone="ghost"
                >
                  <Icon
                    className={
                      copiedId === row.id ? "text-app-success" : undefined
                    }
                    icon={copiedId === row.id ? Tick02Icon : Copy01Icon}
                    size={14}
                  />
                </Button>
              </div>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {t(m.docsAuthHeaderNote)}
          </p>
        </div>

        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              {t(m.docsPresetHeading)}
            </h3>
            <div className="flex items-center gap-2">
              {status.hasApiKey ? (
                <Button
                  data-testid="gateway-docs-toggle-key"
                  loading={loadingKey}
                  onClick={() => void toggleRevealKey()}
                  size="compact"
                  tone="ghost"
                >
                  <Icon
                    icon={revealedKey ? ViewOffSlashIcon : ViewIcon}
                    size={13}
                  />
                  <span>
                    {t(revealedKey ? m.docsHideRealKey : m.docsIncludeRealKey)}
                  </span>
                </Button>
              ) : null}
              <Button
                data-testid="gateway-docs-copy-snippet"
                onClick={() =>
                  void copyText(
                    `preset-${selectedPreset.id}`,
                    selectedPreset.code,
                  )
                }
                size="compact"
                tone="secondary"
              >
                <Icon
                  className={
                    copiedId === `preset-${selectedPreset.id}`
                      ? "text-app-success"
                      : undefined
                  }
                  icon={
                    copiedId === `preset-${selectedPreset.id}`
                      ? Tick02Icon
                      : Copy01Icon
                  }
                  size={13}
                />
                <span>
                  {t(
                    copiedId === `preset-${selectedPreset.id}`
                      ? m.copiedAction
                      : m.docsCopySnippet,
                  )}
                </span>
              </Button>
            </div>
          </div>

          <div
            aria-label={t(m.docsPresetHeading)}
            className="flex flex-wrap gap-1.5"
            role="tablist"
          >
            {presets.map((preset) => {
              const selected = preset.id === selectedPreset.id;
              return (
                <button
                  aria-selected={selected}
                  className={cn(
                    "rounded-lg px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "bg-foreground text-background"
                      : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                  data-testid={`gateway-docs-tab-${preset.id}`}
                  key={preset.id}
                  onClick={() => setActivePreset(preset.id)}
                  role="tab"
                  type="button"
                >
                  {t(preset.label)}
                </button>
              );
            })}
          </div>

          {revealedKey ? (
            <p
              className="rounded-lg bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs text-app-warning"
              role="status"
            >
              {t(m.docsRevealKeyNotice)}
            </p>
          ) : !status.authRequiredEffective ? (
            <p className="text-xs text-muted-foreground">
              {t(m.docsLocalhostOpenNotice)}
            </p>
          ) : null}

          <pre
            className="max-h-72 overflow-x-auto overflow-y-auto rounded-xl border border-border bg-muted/40 p-3.5 font-mono text-xs leading-relaxed text-foreground"
            data-testid="gateway-docs-code"
          >
            <code>{selectedPreset.code}</code>
          </pre>

          {defaultModelId ? (
            <p className="text-[11px] text-muted-foreground">
              {t(m.docsModelHint, { model: defaultModelId })}
            </p>
          ) : null}
        </div>
      </div>
    </ModalDialog>
  );
}
