import {
  ArrowUpRight01Icon,
  BookOpen01Icon,
  Copy01Icon,
  Folder01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import { desktopLocalVaults, isMacPlatform } from "./desktop-bridge";

import { localVaultsMessages as m } from "./local-vaults.messages";
import {
  VAULT_LINE_CHIP_CLASS,
  parseVaultCitations,
  type LocalVaultCitation,
} from "./types";

export interface LocalVaultCitationsCardProps {
  readonly markdown: string;
}

export function LocalVaultCitationsCard({
  markdown,
}: LocalVaultCitationsCardProps) {
  const t = useT();
  const citations = parseVaultCitations(markdown);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const desktop = desktopLocalVaults();
  const revealLabel = isMacPlatform()
    ? t(m.revealInFinder)
    : t(m.revealInFolder);

  const vaultsQuery = useQuery({
    queryKey: ["local-vaults", "desktop-citation-meta"],
    queryFn: () => desktop!.list(),
    enabled: Boolean(desktop) && citations.length > 0,
    staleTime: 30_000,
  });
  const obsidianByVaultId = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const v of vaultsQuery.data ?? []) {
      map.set(v.vault_id, v.is_obsidian_vault);
    }
    return map;
  }, [vaultsQuery.data]);

  if (citations.length === 0) return null;

  return (
    <div
      className="mt-2.5 min-w-0 rounded-xl border border-border bg-muted p-2.5"
      data-local-vault-citations="true"
    >
      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
        <Icon icon={BookOpen01Icon} size={13} />
        <span>{t(m.citationsHeading)}</span>
      </div>
      <div className="space-y-1.5">
        {citations.map((citation: LocalVaultCitation, index) => {
          const key = `${citation.vaultId}:${citation.relativePath}:${String(index)}`;
          const lineLabel =
            citation.startLine !== undefined
              ? citation.endLine !== undefined &&
                citation.endLine !== citation.startLine
                ? `L${String(citation.startLine)}–L${String(citation.endLine)}`
                : `L${String(citation.startLine)}`
              : null;
          return (
            <div
              className="space-y-1.5 rounded-lg border border-border bg-background px-2.5 py-2"
              data-local-vault-citation-item="true"
              key={key}
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="break-all font-mono text-xs font-medium text-foreground">
                    {citation.relativePath}
                  </span>
                  {citation.heading ? (
                    <span className="text-xs text-muted-foreground">
                      # {citation.heading}
                    </span>
                  ) : null}
                  {lineLabel ? (
                    <span className={VAULT_LINE_CHIP_CLASS}>{lineLabel}</span>
                  ) : null}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {desktop ? (
                  <>
                    {obsidianByVaultId.get(citation.vaultId) !== false ? (
                      <Button
                        className="h-6 px-2 text-[11px]"
                        data-vault-citation-open-obsidian="true"
                        onClick={() => {
                          void desktop.openInObsidian({
                            vaultId: citation.vaultId,
                            relativePath: citation.relativePath,
                            ...(citation.heading
                              ? { heading: citation.heading }
                              : {}),
                          });
                        }}
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        <Icon icon={ArrowUpRight01Icon} size={11} />
                        <span>{t(m.openInObsidian)}</span>
                      </Button>
                    ) : null}
                    <Button
                      className="h-6 px-2 text-[11px]"
                      data-vault-citation-reveal-finder="true"
                      onClick={() => {
                        void desktop.revealFile({
                          vaultId: citation.vaultId,
                          relativePath: citation.relativePath,
                        });
                      }}
                      size="compact"
                      tone="ghost"
                      type="button"
                    >
                      <Icon icon={Folder01Icon} size={11} />
                      <span>{revealLabel}</span>
                    </Button>
                  </>
                ) : (
                  <Button
                    className="h-6 px-2 text-[11px]"
                    onClick={() => {
                      void writeClipboardText(
                        lineLabel
                          ? `${citation.relativePath}:${lineLabel}`
                          : citation.relativePath,
                      ).then(() => {
                        setCopiedId(key);
                        setTimeout(() => setCopiedId(null), 1500);
                      });
                    }}
                    size="compact"
                    tone="ghost"
                    type="button"
                  >
                    <Icon
                      icon={copiedId === key ? Tick02Icon : Copy01Icon}
                      size={11}
                    />
                    <span>
                      {copiedId === key
                        ? t(m.copiedLinkButton)
                        : t(m.copyCitationPath)}
                    </span>
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default LocalVaultCitationsCard;
