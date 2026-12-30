import {
  CheckmarkCircle02Icon,
  ComputerTerminal01Icon,
  Copy01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { SourceImpact } from "@/features/local-vaults/impact/entry";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { writeClipboardText } from "@/lib/clipboard";

import { localVaultComputersQuery } from "./api";
import { desktopLocalVaults } from "./desktop-bridge";
import { formatActionError } from "./local-vault-error";
import { LocalVaultsPanel } from "./local-vaults-panel";
import { localVaultsMessages as m } from "./local-vaults.messages";
import { vaultStatusBadgeClass, type LocalVaultCliStatus } from "./types";

const CLI_EXAMPLES = [
  "linger vault mount ~/Obsidian/MyVault",
  'linger vault search "architecture" --json',
  "linger agents list",
  'linger ask research "Summarize Q4 plan" --vault MyVault --file Notes/Plan.md',
  "linger open research",
  "linger airgap status",
] as const;

export function LocalVaultsSettingsPage() {
  const t = useT();
  const { tenantId = "" } = useParams();
  const [searchParams] = useSearchParams();
  const highlightedVaultId = searchParams.get("vault") ?? undefined;
  const { client } = useTeamHubRuntime();
  const desktop = desktopLocalVaults();

  const computersQuery = useQuery({
    ...localVaultComputersQuery(client, tenantId),
    enabled: Boolean(tenantId),
  });
  const computers = computersQuery.data?.items ?? [];
  const activeComputer =
    computers.find((c) => c.status === "online") ?? computers[0];

  const [cliOverride, setCliOverride] = useState<LocalVaultCliStatus | null>(
    null,
  );
  const [installingCli, setInstallingCli] = useState(false);
  const [cliError, setCliError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  const cliQuery = useQuery({
    queryKey: ["local-vaults-cli-status"],
    queryFn: () => desktop!.getCliStatus(),
    enabled: Boolean(desktop),
  });
  const cliStatus = cliOverride ?? cliQuery.data ?? null;

  const handleInstallCli = async () => {
    if (!desktop) return;
    setInstallingCli(true);
    setCliError(null);
    try {
      const res: unknown = await desktop.installCli();
      if (res && typeof res === "object" && !Array.isArray(res)) {
        const cliRes = res as LocalVaultCliStatus & {
          readonly ok?: unknown;
          readonly message?: unknown;
        };
        setCliOverride(cliRes);
        if (cliRes.ok !== true) {
          setCliError(formatActionError(cliRes, t, t(m.cliInstallFailed)));
        }
      } else {
        setCliError(t(m.cliInstallFailed));
      }
    } catch (error) {
      setCliError(formatActionError(error, t, t(m.cliInstallFailed)));
    } finally {
      setInstallingCli(false);
    }
  };

  return (
    <div
      className="mx-auto min-w-0 max-w-4xl space-y-6 pb-10"
      data-local-vaults-settings-page="true"
    >
      <header className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          {t(m.pageTitle)}
        </h1>
        <p className="text-sm text-muted-foreground">{t(m.pageSubtitle)}</p>
      </header>

      <LocalVaultsPanel
        computerId={activeComputer?.computer_id}
        highlightedVaultId={highlightedVaultId}
        tenantId={tenantId}
      />

      <SourceImpact key={tenantId} tenantId={tenantId} />

      <section
        className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-4"
        data-local-vaults-cli-section="true"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Icon icon={ComputerTerminal01Icon} size={16} />
              <h2 className="text-sm font-semibold text-foreground">
                {t(m.cliSectionTitle)}
              </h2>
              {cliStatus ? (
                <span
                  className={vaultStatusBadgeClass(cliStatus.installed, true)}
                >
                  {cliStatus.installed ? (
                    <Icon icon={CheckmarkCircle02Icon} size={11} />
                  ) : null}
                  <span>
                    {cliStatus.installed
                      ? t(m.cliInstalledBadge)
                      : t(m.cliNotInstalledBadge)}
                  </span>
                </span>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              {t(m.cliSectionDescription)}
            </p>
          </div>
          {desktop && cliStatus?.supported ? (
            <Button
              data-voice-risk="never"
              disabled={installingCli}
              onClick={() => void handleInstallCli()}
              size="compact"
              tone={cliStatus.installed ? "secondary" : "primary"}
              type="button"
            >
              {installingCli ? t(m.cliInstallingButton) : t(m.cliInstallButton)}
            </Button>
          ) : null}
        </div>

        {cliError ? (
          <p className="text-xs text-destructive" role="alert">
            {cliError}
          </p>
        ) : null}

        {cliStatus && !cliStatus.onPath ? (
          <div className="space-y-1 rounded-lg border border-border bg-muted p-2.5 text-xs">
            <p className="text-muted-foreground">{t(m.cliPathHint)}</p>
            <div className="flex items-center justify-between gap-2">
              <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] text-foreground">
                {cliStatus.shellSnippet}
              </code>
              <Button
                aria-label={t(
                  copiedCmd === cliStatus.shellSnippet
                    ? a11y.copiedCliPathCommand
                    : a11y.copyCliPathCommand,
                )}
                className="h-7 shrink-0 px-2"
                onClick={() => {
                  void writeClipboardText(cliStatus.shellSnippet).then(() => {
                    setCopiedCmd(cliStatus.shellSnippet);
                    setTimeout(() => setCopiedCmd(null), 1500);
                  });
                }}
                size="compact"
                title={t(
                  copiedCmd === cliStatus.shellSnippet
                    ? a11y.copiedCliPathCommand
                    : a11y.copyCliPathCommand,
                )}
                tone="ghost"
                type="button"
              >
                <Icon
                  icon={
                    copiedCmd === cliStatus.shellSnippet
                      ? Tick02Icon
                      : Copy01Icon
                  }
                  size={12}
                />
              </Button>
            </div>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">
            {t(m.cliExamplesTitle)}
          </div>
          <div className="grid gap-1.5">
            {CLI_EXAMPLES.map((cmd) => (
              <div
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5"
                key={cmd}
              >
                <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] text-foreground">
                  {cmd}
                </code>
                <Button
                  aria-label={t(a11y.copyCliExampleCommand, { command: cmd })}
                  className="h-6 shrink-0 px-1.5"
                  onClick={() => {
                    void writeClipboardText(cmd).then(() => {
                      setCopiedCmd(cmd);
                      setTimeout(() => setCopiedCmd(null), 1500);
                    });
                  }}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  <Icon
                    icon={copiedCmd === cmd ? Tick02Icon : Copy01Icon}
                    size={12}
                  />
                </Button>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
