import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  Copy01Icon,
  File01Icon,
  Folder01Icon,
  HashtagIcon,
  Search01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { searchMessages } from "@/features/search/global-search.messages";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { writeClipboardText } from "@/lib/clipboard";

import {
  filterLocalVaultSearchHits,
  filterLocalVaultStatuses,
  searchMountedLocalVaults,
} from "./api";
import { desktopLocalVaults, isMacPlatform } from "./desktop-bridge";
import { formatActionError } from "./local-vault-error";
import { searchModeCopy } from "./search-mode-copy";
import { localVaultsMessages as m } from "./local-vaults.messages";
import {
  VAULT_LINE_CHIP_CLASS,
  type LocalVaultSearchMode,
  type LocalVaultSearchResult,
  type LocalVaultStatus,
} from "./types";

export interface LocalVaultSearchBoxProps {
  readonly tenantId: string;
  readonly computerId?: string;
  readonly vaults: readonly LocalVaultStatus[];
  readonly defaultVaultId?: string;
  readonly compact?: boolean;
}

export function LocalVaultSearchBox(props: LocalVaultSearchBoxProps) {
  return (
    <LocalVaultSearchBoxBody
      key={`${props.tenantId}:${props.computerId ?? "desktop"}`}
      {...props}
    />
  );
}

function LocalVaultSearchBoxBody({
  tenantId,
  computerId,
  vaults,
  defaultVaultId,
  compact = false,
}: LocalVaultSearchBoxProps) {
  const { t, language } = useTranslation();
  const copy = searchModeCopy(language);
  const [mode, setMode] = useState<LocalVaultSearchMode>("all");
  const { client } = useTeamHubRuntime();
  const [query, setQuery] = useState("");
  const [selectedVaultId, setSelectedVaultId] = useState(defaultVaultId ?? "");
  const [searching, setSearching] = useState(false);
  const [result, setResult] = useState<LocalVaultSearchResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchId = useRef(0);
  const searchingRef = useRef(false);
  const mountedRef = useRef(true);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      searchId.current += 1;
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const desktop = desktopLocalVaults();
  const safeVaults = filterLocalVaultStatuses(vaults);
  const vaultLabelById = new Map(
    safeVaults.map((v) => [v.vault_id, v.label || v.vault_name]),
  );
  const resultHits = filterLocalVaultSearchHits(result?.hits);

  const resetResults = () => {
    // Desktop IPC searches cannot be aborted. Ignore any outstanding response.
    searchId.current++;
    searchingRef.current = false;
    setSearching(false);
    setResult(null);
    setErrorText(null);
  };

  const clearSearch = () => {
    setQuery("");
    resetResults();
    inputRef.current?.focus();
  };

  const search = async (scope: LocalVaultSearchMode) => {
    const trimmed = query.trim();
    if (!trimmed || searchingRef.current || searching) return;
    searchingRef.current = true;
    const requestId = ++searchId.current;
    const capturedTenantId = tenantId;
    const capturedComputerId = computerId;
    setSearching(true);
    setResult(null);
    setErrorText(null);
    try {
      const res = await searchMountedLocalVaults({
        client: client.api,
        tenantId: capturedTenantId,
        computerId: capturedComputerId,
        query: trimmed,
        mode: scope,
        ...(selectedVaultId ? { vaultId: selectedVaultId } : {}),
        limit: compact ? 5 : 10,
      });
      if (!mountedRef.current || requestId !== searchId.current) return;
      if (
        scope !== "all" &&
        !res.searchedScope &&
        !res.degraded &&
        res.hits.every((hit) => !hit.matchKind)
      ) {
        setErrorText(copy.unsupported);
        return;
      }
      setResult(res);
    } catch (error) {
      if (!mountedRef.current || requestId !== searchId.current) return;
      setErrorText(formatActionError(error, t));
    } finally {
      if (mountedRef.current && requestId === searchId.current) {
        searchingRef.current = false;
        setSearching(false);
      }
    }
  };

  return (
    <section
      className="min-w-0 rounded-xl border border-border bg-card p-3.5"
      data-local-vault-search-box="true"
    >
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <Icon icon={Search01Icon} size={15} />
          <span>{t(m.searchSectionTitle)}</span>
        </div>
        {result && !result.degraded ? (
          <span
            className="rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums"
            data-local-vault-search-latency="true"
          >
            {t(m.searchLatency, {
              count: resultHits.length,
              ms: result.duration_ms ?? 0,
            })}
          </span>
        ) : null}
      </div>

      <div
        role="group"
        aria-label={copy.scope}
        className="mb-2.5 inline-flex max-w-full gap-0.5 rounded-lg bg-muted p-1"
      >
        {(["all", "filename", "content"] as const).map((scope) => (
          <button
            key={scope}
            type="button"
            aria-pressed={scope === mode}
            className="rounded-md px-3 py-1 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
            onClick={() => {
              if (scope === mode) return;
              resetResults();
              setMode(scope);
            }}
          >
            {copy[scope]}
          </button>
        ))}
      </div>

      <form
        className="flex flex-col gap-2 sm:flex-row sm:items-center"
        onSubmit={(event) => {
          event.preventDefault();
          void search(mode);
        }}
      >
        <div className="relative min-w-0 flex-1">
          <input
            aria-label={t(m.searchSectionTitle)}
            className="h-9 w-full rounded-lg border border-input bg-background pr-9 pl-3 text-sm text-foreground placeholder:text-app-placeholder focus:outline-none focus:ring-2 focus:ring-ring [&::-webkit-search-cancel-button]:hidden"
            data-local-vault-search-input="true"
            onChange={(event) => {
              setQuery(event.target.value);
              resetResults();
            }}
            placeholder={t(m.searchPlaceholder)}
            ref={inputRef}
            type="search"
            value={query}
          />
          {query ? (
            <div className="absolute inset-y-0 right-1 flex items-center">
              <Button
                aria-label={t(searchMessages.clearSearch)}
                onClick={clearSearch}
                size="compactIcon"
                tone="ghost"
                type="button"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </Button>
            </div>
          ) : null}
        </div>
        {safeVaults.length > 1 && !defaultVaultId ? (
          <Select
            aria-label={t(m.allVaultsFilter)}
            className="h-9 max-w-full text-xs sm:w-48"
            onValueChange={(next) => {
              setSelectedVaultId(next === "__all__" ? "" : next);
              resetResults();
            }}
            value={selectedVaultId || "__all__"}
            variant="field"
          >
            <SelectItem value="__all__">{t(m.allVaultsFilter)}</SelectItem>
            {safeVaults.map((v) => (
              <SelectItem key={v.vault_id} value={v.vault_id}>
                {v.label || v.vault_name}
              </SelectItem>
            ))}
          </Select>
        ) : null}
        <Button
          className="h-9 shrink-0"
          data-local-vault-search-submit="true"
          disabled={searching || query.trim().length === 0}
          size="compact"
          tone="primary"
          type="submit"
        >
          {searching ? t(m.searchingButton) : t(m.searchButton)}
        </Button>
      </form>

      {errorText ? (
        <p className="mt-2 text-xs text-destructive" role="alert">
          {errorText}
        </p>
      ) : null}

      {result ? (
        <div className="mt-3 space-y-2" data-local-vault-search-results="true">
          {result.degraded ? (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted px-3 py-2.5 text-xs leading-relaxed"
            >
              {result.searchedScope === "partial" ? (
                <p>{copy.partial}</p>
              ) : (
                <div>
                  <p className="font-medium">
                    {result.contentIndexState === "disabled"
                      ? copy.disabled
                      : result.contentIndexState === "unindexed"
                        ? copy.unindexed
                        : copy.unavailable}
                  </p>
                  <p className="text-muted-foreground">
                    {mode === "content" ? copy.none : copy.filenameOnly}
                  </p>
                </div>
              )}
              {mode === "content" ? (
                <Button
                  type="button"
                  size="compact"
                  tone="secondary"
                  onClick={() => {
                    setMode("filename");
                    void search("filename");
                  }}
                >
                  {copy.retry}
                </Button>
              ) : null}
            </div>
          ) : null}
          {!result.degraded && resultHits.length === 0 ? (
            <div className="space-y-2 rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
              <p>{t(m.searchEmpty)}</p>
              <Button onClick={clearSearch} size="compact" type="button">
                {t(searchMessages.clearSearch)}
              </Button>
            </div>
          ) : (
            resultHits.map((hit, idx) => {
              const key = `${hit.vault_id}:${hit.rel_path}:${String(hit.start_line)}:${String(idx)}`;
              const hitTags: readonly string[] = Array.isArray(hit.tags)
                ? hit.tags.filter(
                    (tag): tag is string => typeof tag === "string",
                  )
                : [];
              return (
                <article
                  className="min-w-0 rounded-lg border border-border bg-background p-2.5"
                  data-local-vault-search-hit="true"
                  key={key}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-foreground">
                        <Icon icon={File01Icon} size={13} />
                        <span className="truncate">{hit.title}</span>
                        {hit.matchKind ? (
                          <span
                            className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground"
                            data-match-kind={hit.matchKind}
                          >
                            {copy[hit.matchKind]}
                          </span>
                        ) : null}
                        {hit.matchKind !== "filename" ? (
                          <span className={VAULT_LINE_CHIP_CLASS}>
                            L{hit.start_line}–L{hit.end_line}
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                        {vaultLabelById.get(hit.vault_id) || hit.vault_name} /{" "}
                        {hit.rel_path}
                        {hit.heading_path ? ` › ${hit.heading_path}` : ""}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1">
                      {desktop && hit.is_obsidian_vault ? (
                        <Button
                          aria-label={t(a11y.openHitInObsidianTarget, {
                            title: hit.title,
                          })}
                          className="h-7 px-2 text-[11px]"
                          onClick={() => {
                            void desktop.openInObsidian({
                              vaultId: hit.vault_id,
                              relativePath: hit.rel_path,
                              ...(hit.heading_path
                                ? {
                                    heading: hit.heading_path
                                      .split(" > ")
                                      .at(-1),
                                  }
                                : {}),
                            });
                          }}
                          size="compact"
                          tone="secondary"
                          type="button"
                        >
                          <Icon icon={ArrowUpRight01Icon} size={12} />
                          <span>{t(m.openInObsidian)}</span>
                        </Button>
                      ) : null}
                      {desktop ? (
                        <Button
                          aria-label={t(
                            isMacPlatform()
                              ? a11y.revealHitInFinderTarget
                              : a11y.revealHitInFolderTarget,
                            { title: hit.title },
                          )}
                          className="h-7 px-2 text-[11px]"
                          onClick={() => {
                            void desktop.revealFile({
                              vaultId: hit.vault_id,
                              relativePath: hit.rel_path,
                            });
                          }}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          <Icon icon={Folder01Icon} size={12} />
                          <span>
                            {isMacPlatform()
                              ? t(m.revealInFinder)
                              : t(m.revealInFolder)}
                          </span>
                        </Button>
                      ) : (
                        <Button
                          aria-label={t(a11y.copyHitCitationTarget, {
                            title: hit.title,
                          })}
                          className="h-7 px-2 text-[11px]"
                          onClick={() => {
                            void writeClipboardText(
                              `${hit.vault_name}/${hit.rel_path}:L${String(hit.start_line)}`,
                            ).then(() => {
                              if (!mountedRef.current) return;
                              setCopiedKey(key);
                              if (copiedTimerRef.current !== null) {
                                clearTimeout(copiedTimerRef.current);
                              }
                              copiedTimerRef.current = setTimeout(() => {
                                copiedTimerRef.current = null;
                                if (!mountedRef.current) return;
                                setCopiedKey(null);
                              }, 1500);
                            });
                          }}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          <Icon
                            icon={copiedKey === key ? Tick02Icon : Copy01Icon}
                            size={12}
                          />
                          <span>
                            {copiedKey === key
                              ? t(m.copiedLinkButton)
                              : t(m.copyCitationPath)}
                          </span>
                        </Button>
                      )}
                    </div>
                  </div>
                  {hit.snippet ? (
                    <p className="mt-1.5 break-words text-xs leading-relaxed text-muted-foreground">
                      {hit.snippet}
                    </p>
                  ) : null}
                  {hitTags.length > 0 ? (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {hitTags.slice(0, 5).map((tag) => (
                        <span
                          className="inline-flex items-center gap-0.5 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                          key={tag}
                        >
                          <Icon icon={HashtagIcon} size={10} />
                          {tag}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </article>
              );
            })
          )}
        </div>
      ) : null}
    </section>
  );
}
