import { Cancel01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  classifyWikiSuggestionsError,
  voiceVocabularyWikiSuggestionsQueryOptions,
  type VocabularyMutationOutcome,
  type WikiSuggestionsErrorKind,
} from "./voice-vocabulary-api";
import { voiceVocabularyLanguagesMessages as m } from "./voice-vocabulary-languages.messages";
import {
  availableWikiSourceKinds,
  filterWikiSuggestions,
  MAX_CUSTOM_VOCABULARY_TERMS,
  normalizeVocabularyKey,
  remainingVocabularySlots,
  type NormalizedWikiSuggestion,
  type WikiSuggestionSourceKind,
} from "./voice-vocabulary-model";

export interface WikiVocabularyImportDialogProps {
  readonly existingTerms: readonly string[];
  readonly onClose: () => void;
  readonly onConfirmImport: (
    terms: readonly string[],
  ) => Promise<VocabularyMutationOutcome>;
  readonly tenantId: string;
}

function sourceKindLabel(kind: WikiSuggestionSourceKind, t: Translate): string {
  switch (kind) {
    case "contact":
      return t(m.wikiSourceContact);
    case "client":
      return t(m.wikiSourceClient);
    case "project":
      return t(m.wikiSourceProject);
    case "glossary":
      return t(m.wikiSourceGlossary);
    case "topic":
      return t(m.wikiSourceTopic);
    case "entity":
      return t(m.wikiSourceEntity);
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

interface WikiSuggestionsFilterBarProps {
  readonly activeCategory: "all" | WikiSuggestionSourceKind;
  readonly availableCategories: readonly WikiSuggestionSourceKind[];
  readonly categoryCounts: ReadonlyMap<WikiSuggestionSourceKind, number>;
  readonly importing: boolean;
  readonly onCategoryChange: (next: "all" | WikiSuggestionSourceKind) => void;
  readonly onClearSelection: () => void;
  readonly onSearchChange: (next: string) => void;
  readonly onSelectAllVisible: () => void;
  readonly remainingAfterSelection: number;
  readonly searchQuery: string;
  readonly selectableVisibleCount: number;
  readonly selectedCount: number;
  readonly totalCount: number;
}

function WikiSuggestionsFilterBar({
  activeCategory,
  availableCategories,
  categoryCounts,
  importing,
  onCategoryChange,
  onClearSelection,
  onSearchChange,
  onSelectAllVisible,
  remainingAfterSelection,
  searchQuery,
  selectableVisibleCount,
  selectedCount,
  totalCount,
}: WikiSuggestionsFilterBarProps) {
  const t = useT();

  return (
    <>
      <div className="relative">
        <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-muted-foreground">
          <Icon icon={Search01Icon} size={14} />
        </span>
        <input
          aria-label={t(m.wikiSearchLabel)}
          className="ui-field-control w-full pl-8 pr-8 text-sm text-foreground placeholder:text-app-placeholder"
          onChange={(event) => onSearchChange(event.target.value)}
          placeholder={t(m.wikiSearchPlaceholder)}
          type="text"
          value={searchQuery}
        />
        {searchQuery.length > 0 ? (
          <button
            aria-label={t(m.wikiClearSearch)}
            className="absolute inset-y-0 right-2 inline-flex items-center justify-center rounded-md px-1 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            onClick={() => onSearchChange("")}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={13} />
          </button>
        ) : null}
      </div>

      {availableCategories.length > 1 ? (
        <div
          aria-label={t(m.wikiCategoryFilterLabel)}
          className="flex flex-wrap items-center gap-1.5"
          role="group"
        >
          <button
            aria-pressed={activeCategory === "all"}
            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${
              activeCategory === "all"
                ? "border-primary/40 bg-primary/10 text-foreground"
                : "border-border bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
            onClick={() => onCategoryChange("all")}
            type="button"
          >
            <span>{t(m.wikiSourceAll)}</span>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {totalCount}
            </span>
          </button>
          {availableCategories.map((kind) => {
            const active = activeCategory === kind;
            return (
              <button
                aria-pressed={active}
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${
                  active
                    ? "border-primary/40 bg-primary/10 text-foreground"
                    : "border-border bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                }`}
                key={kind}
                onClick={() => onCategoryChange(kind)}
                type="button"
              >
                <span>{sourceKindLabel(kind, t)}</span>
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  {categoryCounts.get(kind) ?? 0}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {selectableVisibleCount > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <button
            className="font-medium text-foreground/80 underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none"
            disabled={importing || remainingAfterSelection === 0}
            onClick={onSelectAllVisible}
            type="button"
          >
            {t(m.wikiSelectAllVisible)}
          </button>
          {selectedCount > 0 ? (
            <button
              className="text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none"
              disabled={importing}
              onClick={onClearSelection}
              type="button"
            >
              {t(m.wikiClearSelection)}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

interface WikiSuggestionsListProps {
  readonly existingKeySet: ReadonlySet<string>;
  readonly importing: boolean;
  readonly items: readonly NormalizedWikiSuggestion[];
  readonly onToggle: (key: string) => void;
  readonly remainingAfterSelection: number;
  readonly selectedKeys: ReadonlySet<string>;
}

function WikiSuggestionsList({
  existingKeySet,
  importing,
  items,
  onToggle,
  remainingAfterSelection,
  selectedKeys,
}: WikiSuggestionsListProps) {
  const t = useT();

  if (items.length === 0) {
    return (
      <p className="rounded-xl bg-muted/45 px-3 py-4 text-xs text-muted-foreground">
        {t(m.wikiNoMatches)}
      </p>
    );
  }

  return (
    <ul className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
      {items.map((item) => {
        const alreadyAdded =
          item.alreadyInVocabulary || existingKeySet.has(item.key);
        const checked = selectedKeys.has(item.key);
        const quotaBlocked =
          !alreadyAdded && !checked && remainingAfterSelection === 0;
        const disabled = alreadyAdded || quotaBlocked || importing;

        return (
          <li key={item.key}>
            <label
              className={`flex items-center gap-3 rounded-xl border px-3 py-2 text-sm transition-colors motion-reduce:transition-none ${
                alreadyAdded
                  ? "cursor-not-allowed border-border/60 bg-muted/45 opacity-65"
                  : checked
                    ? "cursor-pointer border-primary/40 bg-primary/10"
                    : quotaBlocked
                      ? "cursor-not-allowed border-border/60 bg-card opacity-55"
                      : "cursor-pointer border-border bg-card hover:bg-accent"
              }`}
            >
              <input
                aria-label={item.term}
                checked={alreadyAdded || checked}
                className="size-4 shrink-0 accent-primary"
                disabled={disabled}
                onChange={() => onToggle(item.key)}
                type="checkbox"
              />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="truncate font-medium text-foreground">
                    {item.term}
                  </span>
                  <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                    {sourceKindLabel(item.sourceKind, t)}
                  </span>
                  {alreadyAdded ? (
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                      {t(m.wikiAlreadyAdded)}
                    </span>
                  ) : null}
                </span>
                <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                  {item.pageTitle}
                </span>
              </span>
            </label>
          </li>
        );
      })}
    </ul>
  );
}

function WikiSuggestionsStatusView({
  errorKind,
  isPending,
  onRetry,
}: {
  readonly errorKind: WikiSuggestionsErrorKind | null;
  readonly isPending: boolean;
  readonly onRetry: () => void;
}) {
  const t = useT();
  if (isPending) {
    return (
      <div
        className="flex items-center gap-2 rounded-xl bg-muted/45 px-3 py-4 text-xs text-muted-foreground"
        role="status"
      >
        <Spinner size={14} />
        <span>{t(m.wikiLoading)}</span>
      </div>
    );
  }
  if (errorKind === "unsupported") {
    return (
      <div className="rounded-xl bg-muted/45 px-3 py-3">
        <FormFeedback tone="info">{t(m.wikiUnsupported)}</FormFeedback>
      </div>
    );
  }
  if (errorKind === "unauthorized") {
    return (
      <div className="rounded-xl bg-muted/45 px-3 py-3">
        <FormFeedback tone="danger">{t(m.wikiUnauthorized)}</FormFeedback>
      </div>
    );
  }
  if (errorKind === "failed") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/45 px-3 py-3">
        <FormFeedback tone="danger">{t(m.wikiLoadFailed)}</FormFeedback>
        <Button onClick={onRetry} size="compact" tone="secondary" type="button">
          {t(m.wikiRetryAction)}
        </Button>
      </div>
    );
  }
  return (
    <p className="rounded-xl bg-muted/45 px-3 py-4 text-xs text-muted-foreground">
      {t(m.wikiEmpty)}
    </p>
  );
}

function WikiSuggestionsDialogFooter({
  disableConfirm,
  importing,
  onCancel,
  onConfirm,
  remainingAfterSelection,
  selectedCount,
}: {
  readonly disableConfirm: boolean;
  readonly importing: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
  readonly remainingAfterSelection: number;
  readonly selectedCount: number;
}) {
  const t = useT();
  return (
    <div className="flex w-full flex-wrap items-center justify-between gap-3">
      <span className="text-xs text-muted-foreground tabular-nums">
        {t(m.wikiQuotaSummary, {
          remaining: remainingAfterSelection,
          selected: selectedCount,
        })}
      </span>
      <div className="flex items-center gap-2">
        <Button
          data-voice-close=""
          disabled={importing}
          onClick={onCancel}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(commonMessages.cancel)}
        </Button>
        <Button
          disabled={disableConfirm}
          loading={importing}
          onClick={onConfirm}
          size="compact"
          tone="primary"
          type="button"
        >
          {importing
            ? t(m.wikiImporting)
            : t(m.wikiConfirmImport, { count: selectedCount })}
        </Button>
      </div>
    </div>
  );
}

function pruneSelectedKeys(
  keys: ReadonlySet<string>,
  allowed: ReadonlySet<string>,
  limit: number,
): Set<string> {
  const next = new Set<string>();
  for (const key of keys) {
    if (next.size >= limit) break;
    if (allowed.has(key)) {
      next.add(key);
    }
  }
  return next;
}

export function WikiVocabularyImportDialog({
  existingTerms,
  onClose,
  onConfirmImport,
  tenantId,
}: WikiVocabularyImportDialogProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [searchQuery, setSearchQuery] = useState("");
  const [activeCategory, setActiveCategory] = useState<
    "all" | WikiSuggestionSourceKind
  >("all");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const importLockRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const suggestionsQuery = useQuery(
    voiceVocabularyWikiSuggestionsQueryOptions(client, tenantId, true),
  );

  const existingKeySet = useMemo(() => {
    const keys = new Set<string>();
    for (const term of existingTerms) {
      keys.add(normalizeVocabularyKey(term));
    }
    return keys;
  }, [existingTerms]);

  const suggestions = useMemo(
    () => suggestionsQuery.data ?? [],
    [suggestionsQuery.data],
  );

  const availableCategories = useMemo(
    () => availableWikiSourceKinds(suggestions),
    [suggestions],
  );

  const effectiveCategory: "all" | WikiSuggestionSourceKind =
    activeCategory === "all" || availableCategories.includes(activeCategory)
      ? activeCategory
      : "all";

  const categoryCounts = useMemo(() => {
    const counts = new Map<WikiSuggestionSourceKind, number>();
    for (const item of suggestions) {
      counts.set(item.sourceKind, (counts.get(item.sourceKind) ?? 0) + 1);
    }
    return counts;
  }, [suggestions]);

  const filteredSuggestions = useMemo(
    () =>
      filterWikiSuggestions(suggestions, {
        query: searchQuery,
        sourceKind: effectiveCategory,
      }),
    [effectiveCategory, searchQuery, suggestions],
  );

  const initialRemaining = remainingVocabularySlots(existingTerms.length);

  const selectableKeySet = useMemo(() => {
    const valid = new Set<string>();
    for (const item of suggestions) {
      if (!item.alreadyInVocabulary && !existingKeySet.has(item.key)) {
        valid.add(item.key);
      }
    }
    return valid;
  }, [existingKeySet, suggestions]);

  const [selectionState, setSelectionState] = useState<{
    readonly keys: ReadonlySet<string>;
    readonly scope: ReadonlySet<string>;
  }>(() => ({ keys: new Set(), scope: selectableKeySet }));

  if (selectionState.scope !== selectableKeySet) {
    setSelectionState({
      keys: pruneSelectedKeys(
        selectionState.keys,
        selectableKeySet,
        initialRemaining,
      ),
      scope: selectableKeySet,
    });
  }

  const effectiveSelectedKeys = useMemo(
    () =>
      pruneSelectedKeys(
        selectionState.keys,
        selectableKeySet,
        initialRemaining,
      ),
    [initialRemaining, selectableKeySet, selectionState.keys],
  );

  const selectedCount = effectiveSelectedKeys.size;
  const remainingAfterSelection = Math.max(0, initialRemaining - selectedCount);

  const selectableVisible = useMemo(
    () =>
      filteredSuggestions.filter(
        (item) => !item.alreadyInVocabulary && !existingKeySet.has(item.key),
      ),
    [existingKeySet, filteredSuggestions],
  );

  function handleSafeClose() {
    if (importLockRef.current || importing) return;
    onClose();
  }

  function toggleItem(key: string) {
    if (importLockRef.current || importing) return;
    setImportError(null);
    setSelectionState((current) => {
      const next = pruneSelectedKeys(
        current.keys,
        selectableKeySet,
        initialRemaining,
      );
      if (!selectableKeySet.has(key)) {
        return { keys: next, scope: selectableKeySet };
      }
      if (next.has(key)) {
        next.delete(key);
        return { keys: next, scope: selectableKeySet };
      }
      if (next.size >= initialRemaining) {
        return { keys: next, scope: selectableKeySet };
      }
      next.add(key);
      return { keys: next, scope: selectableKeySet };
    });
  }

  function handleSelectAllVisible() {
    if (importLockRef.current || importing) return;
    setImportError(null);
    setSelectionState((current) => {
      const next = pruneSelectedKeys(
        current.keys,
        selectableKeySet,
        initialRemaining,
      );
      for (const item of selectableVisible) {
        if (next.size >= initialRemaining) break;
        next.add(item.key);
      }
      return { keys: next, scope: selectableKeySet };
    });
  }

  function handleClearSelection() {
    if (importLockRef.current || importing) return;
    setImportError(null);
    setSelectionState({ keys: new Set(), scope: selectableKeySet });
  }

  async function handleConfirm() {
    if (importLockRef.current || importing || selectedCount === 0) return;
    const chosenTerms: string[] = [];
    for (const item of suggestions) {
      if (effectiveSelectedKeys.has(item.key)) {
        chosenTerms.push(item.term);
      }
    }
    if (chosenTerms.length === 0) return;

    importLockRef.current = true;
    setImporting(true);
    setImportError(null);
    try {
      const result = await onConfirmImport(chosenTerms);
      if (!mountedRef.current) return;
      if (result.ok) {
        onClose();
      } else {
        setImportError(result.errorMessage ?? t(m.vocabSaveFailed));
      }
    } catch {
      if (mountedRef.current) {
        setImportError(t(m.vocabSaveFailed));
      }
    } finally {
      importLockRef.current = false;
      if (mountedRef.current) {
        setImporting(false);
      }
    }
  }

  const errorKind = suggestionsQuery.isError
    ? classifyWikiSuggestionsError(suggestionsQuery.error)
    : null;

  return (
    <ModalDialog
      closeOnBackdrop={!importing}
      description={t(m.wikiModalDescription)}
      footer={
        <WikiSuggestionsDialogFooter
          disableConfirm={
            importing ||
            selectedCount === 0 ||
            suggestionsQuery.isPending ||
            suggestionsQuery.isError
          }
          importing={importing}
          onCancel={handleSafeClose}
          onConfirm={() => {
            void handleConfirm();
          }}
          remainingAfterSelection={remainingAfterSelection}
          selectedCount={selectedCount}
        />
      }
      onCancel={handleSafeClose}
      onClose={handleSafeClose}
      size="md"
      title={t(m.wikiModalTitle)}
      trapFocus
    >
      <div className="space-y-3 px-5 py-4">
        {suggestionsQuery.isPending ||
        errorKind !== null ||
        suggestions.length === 0 ? (
          <WikiSuggestionsStatusView
            errorKind={errorKind}
            isPending={suggestionsQuery.isPending}
            onRetry={() => {
              void suggestionsQuery.refetch();
            }}
          />
        ) : (
          <>
            {initialRemaining === 0 ? (
              <div className="rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs text-app-warning">
                {t(m.wikiQuotaFullNote, { max: MAX_CUSTOM_VOCABULARY_TERMS })}
              </div>
            ) : null}

            <WikiSuggestionsFilterBar
              activeCategory={effectiveCategory}
              availableCategories={availableCategories}
              categoryCounts={categoryCounts}
              importing={importing}
              onCategoryChange={setActiveCategory}
              onClearSelection={handleClearSelection}
              onSearchChange={setSearchQuery}
              onSelectAllVisible={handleSelectAllVisible}
              remainingAfterSelection={remainingAfterSelection}
              searchQuery={searchQuery}
              selectableVisibleCount={selectableVisible.length}
              selectedCount={selectedCount}
              totalCount={suggestions.length}
            />

            <WikiSuggestionsList
              existingKeySet={existingKeySet}
              importing={importing}
              items={filteredSuggestions}
              onToggle={toggleItem}
              remainingAfterSelection={remainingAfterSelection}
              selectedKeys={effectiveSelectedKeys}
            />

            {importError ? (
              <FormFeedback tone="danger">{importError}</FormFeedback>
            ) : null}
          </>
        )}
      </div>
    </ModalDialog>
  );
}
