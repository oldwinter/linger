import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Calendar03Icon,
  Cancel01Icon,
  Delete02Icon,
  InformationCircleIcon,
  SlidersHorizontalIcon,
  SourceCodeIcon,
  Tag01Icon,
  TextFontIcon,
  ToggleOnIcon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";

import {
  canonicalPropertyKey,
  isValidPropertyKey,
  renameFrontmatterProperty,
  updateFrontmatterPropertyValue,
  type FrontmatterComplexEntry,
  type FrontmatterPropertyEntry,
  type FrontmatterPropertyType,
  type ParsedFrontmatterDocument,
} from "./frontmatter-codec";
import { markdownPreviewEditorMessages as m } from "./markdown-preview-editor-lingerx.messages";

type PropertyRowFlusher = (currentMarkdown: string) => string;

interface MarkdownPreviewPropertiesProps {
  readonly flushPendingRef?: MutableRefObject<
    ((currentMarkdown: string) => string) | null
  >;
  readonly onAddProperty: (
    key: string,
    valueType: FrontmatterPropertyType,
  ) => void;
  readonly onChangePropertyType: (
    entryId: string,
    valueType: FrontmatterPropertyType,
  ) => void;
  readonly onChangePropertyValue: (
    entryId: string,
    value: string | readonly string[] | boolean,
    coalesceKey?: string,
  ) => void;
  readonly onDeleteProperty: (entryId: string) => void;
  readonly onPendingInputChange?: (hasPending: boolean) => void;
  readonly onRenameProperty: (entryId: string, nextKey: string) => void;
  readonly onSwitchToSource: () => void;
  readonly parsed: ParsedFrontmatterDocument;
  readonly resetNonce?: number;
}

/**
 * Obsidian/Town-style compact document properties table rendered above the
 * Markdown body in Read & Edit mode. Gracefully degrades complex or custom
 * properties without ever crashing or corrupting raw file content.
 */
export function MarkdownPreviewProperties({
  flushPendingRef,
  onAddProperty,
  onChangePropertyType,
  onChangePropertyValue,
  onDeleteProperty,
  onPendingInputChange,
  onRenameProperty,
  onSwitchToSource,
  parsed,
  resetNonce = 0,
}: MarkdownPreviewPropertiesProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(true);
  const [adding, setAdding] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newType, setNewType] = useState<FrontmatterPropertyType>("text");
  const [addError, setAddError] = useState<string | null>(null);
  const [prevResetNonce, setPrevResetNonce] = useState(resetNonce);
  const rowFlushersRef = useRef(new Map<string, PropertyRowFlusher>());
  const pendingRowIdsRef = useRef(new Set<string>());
  const onPendingInputChangeRef = useRef(onPendingInputChange);

  useLayoutEffect(() => {
    onPendingInputChangeRef.current = onPendingInputChange;
  }, [onPendingInputChange]);

  if (resetNonce !== prevResetNonce) {
    setPrevResetNonce(resetNonce);
    setAdding(false);
    setNewKey("");
    setNewType("text");
    setAddError(null);
  }

  const reportRowPending = useCallback((rowId: string, pending: boolean) => {
    const set = pendingRowIdsRef.current;
    const prevSize = set.size;
    if (pending) {
      set.add(rowId);
    } else {
      set.delete(rowId);
    }
    if (prevSize > 0 !== set.size > 0) {
      onPendingInputChangeRef.current?.(set.size > 0);
    }
  }, []);

  useEffect(() => {
    if (!flushPendingRef) return;
    flushPendingRef.current = (currentMarkdown: string) => {
      let next = currentMarkdown;
      for (const flusher of rowFlushersRef.current.values()) {
        next = flusher(next);
      }
      // Clear local tracking set silently without broadcasting an intermediate
      // clean state; MarkdownPreviewEditor atomically commits `next` before
      // publishing the resulting dirty state.
      pendingRowIdsRef.current.clear();
      return next;
    };
    return () => {
      flushPendingRef.current = null;
    };
  }, [flushPendingRef]);

  const visibleEntries = useMemo(
    () =>
      parsed.entries.filter(
        (entry): entry is FrontmatterPropertyEntry | FrontmatterComplexEntry =>
          entry.kind === "property" || entry.kind === "complex",
      ),
    [parsed.entries],
  );

  const existingKeys = useMemo(
    () =>
      new Set(visibleEntries.map((entry) => canonicalPropertyKey(entry.key))),
    [visibleEntries],
  );

  function handleConfirmAdd() {
    const trimmed = newKey.trim();
    if (!isValidPropertyKey(trimmed)) {
      setAddError(t(m.invalidKeyError));
      return;
    }
    if (existingKeys.has(canonicalPropertyKey(trimmed))) {
      setAddError(t(m.duplicateKeyError));
      return;
    }
    onAddProperty(trimmed, newType);
    setNewKey("");
    setNewType("text");
    setAddError(null);
    setAdding(false);
    setExpanded(true);
  }

  function handleCancelAdd() {
    setNewKey("");
    setNewType("text");
    setAddError(null);
    setAdding(false);
  }

  // Malformed frontmatter: gentle read-only degradation card, never wipes raw content.
  if (parsed.status === "malformed") {
    return (
      <section
        aria-label={t(m.propertiesSectionAria)}
        className="mb-6 rounded-lg border border-border bg-muted/40 px-3.5 py-2.5"
        data-testid="md-properties-malformed"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <Icon
              className="shrink-0 text-app-warning"
              icon={InformationCircleIcon}
              size={15}
            />
            <span className="leading-5">{t(m.malformedPropertiesNotice)}</span>
          </div>
          <Button
            data-testid="md-properties-switch-source"
            onClick={onSwitchToSource}
            size="compact"
            tone="secondary"
          >
            <Icon icon={SourceCodeIcon} size={13} />
            {t(m.switchToSource)}
          </Button>
        </div>
      </section>
    );
  }

  // No properties yet: restrained single-line trigger button.
  if (parsed.status === "none" || visibleEntries.length === 0) {
    return (
      <section
        aria-label={t(m.propertiesSectionAria)}
        className="mb-5"
        data-testid="md-properties-empty"
      >
        {adding ? (
          <div className="rounded-lg border border-border bg-card p-3">
            <AddPropertyRow
              addError={addError}
              newKey={newKey}
              newType={newType}
              onCancel={handleCancelAdd}
              onChangeKey={(value) => {
                setNewKey(value);
                setAddError(null);
              }}
              onChangeType={setNewType}
              onConfirm={handleConfirmAdd}
            />
          </div>
        ) : (
          <button
            className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="md-properties-add-trigger"
            onClick={() => setAdding(true)}
            type="button"
          >
            <Icon icon={Add01Icon} size={13} />
            <span>{t(m.addProperty)}</span>
          </button>
        )}
      </section>
    );
  }

  return (
    <section
      aria-label={t(m.propertiesSectionAria)}
      className="mb-6 rounded-lg border border-border bg-muted/25"
      data-testid="md-properties-table"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <button
          aria-expanded={expanded}
          aria-label={
            expanded ? t(m.collapseProperties) : t(m.expandProperties)
          }
          className="inline-flex min-w-0 items-center gap-1.5 rounded-sm text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="md-properties-toggle"
          onClick={() => setExpanded((current) => !current)}
          type="button"
        >
          <Icon
            icon={expanded ? ArrowDown01Icon : ArrowRight01Icon}
            size={14}
          />
          <Icon icon={SlidersHorizontalIcon} size={13} />
          <span>{t(m.propertiesTitle)}</span>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
            {visibleEntries.length}
          </span>
        </button>

        <button
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="md-properties-add-trigger"
          onClick={() => {
            setExpanded(true);
            setAdding(true);
          }}
          type="button"
        >
          <Icon icon={Add01Icon} size={13} />
          <span>{t(m.addProperty)}</span>
        </button>
      </div>

      {expanded ? (
        <div className="border-t border-border/80">
          <div className="divide-y divide-border/60">
            {visibleEntries.map((entry) =>
              entry.kind === "complex" ? (
                <ComplexPropertyRow
                  entry={entry}
                  key={entry.id}
                  onSwitchToSource={onSwitchToSource}
                />
              ) : (
                <EditablePropertyRow
                  entry={entry}
                  existingKeys={existingKeys}
                  key={entry.id}
                  onChangeType={onChangePropertyType}
                  onChangeValue={onChangePropertyValue}
                  onDelete={onDeleteProperty}
                  onPendingChange={reportRowPending}
                  onRename={onRenameProperty}
                  resetNonce={resetNonce}
                  rowFlushersRef={rowFlushersRef}
                />
              ),
            )}
          </div>

          {adding ? (
            <div className="border-t border-border/60 bg-card/60 px-3 py-2.5">
              <AddPropertyRow
                addError={addError}
                newKey={newKey}
                newType={newType}
                onCancel={handleCancelAdd}
                onChangeKey={(value) => {
                  setNewKey(value);
                  setAddError(null);
                }}
                onChangeType={setNewType}
                onConfirm={handleConfirmAdd}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function PropertyTypeIcon({
  type,
}: {
  readonly type: FrontmatterPropertyType;
}) {
  const icon =
    type === "list"
      ? Tag01Icon
      : type === "date"
        ? Calendar03Icon
        : type === "boolean"
          ? ToggleOnIcon
          : TextFontIcon;
  return (
    <Icon className="shrink-0 text-muted-foreground" icon={icon} size={13} />
  );
}

function EditablePropertyRow({
  entry,
  existingKeys,
  onChangeType,
  onChangeValue,
  onDelete,
  onPendingChange,
  onRename,
  resetNonce,
  rowFlushersRef,
}: {
  readonly entry: FrontmatterPropertyEntry;
  readonly existingKeys: ReadonlySet<string>;
  readonly onChangeType: (
    entryId: string,
    valueType: FrontmatterPropertyType,
  ) => void;
  readonly onChangeValue: (
    entryId: string,
    value: string | readonly string[] | boolean,
    coalesceKey?: string,
  ) => void;
  readonly onDelete: (entryId: string) => void;
  readonly onPendingChange: (rowId: string, pending: boolean) => void;
  readonly onRename: (entryId: string, nextKey: string) => void;
  readonly resetNonce: number;
  readonly rowFlushersRef: MutableRefObject<Map<string, PropertyRowFlusher>>;
}) {
  const t = useT();
  const [keyDraft, setKeyDraft] = useState(entry.key);
  const [prevPropKey, setPrevPropKey] = useState(entry.key);
  const [prevResetNonce, setPrevResetNonce] = useState(resetNonce);
  const [tagDraft, setTagDraft] = useState("");
  const keyDraftRef = useRef(keyDraft);
  const tagDraftRef = useRef(tagDraft);
  const entryRef = useRef(entry);
  const existingKeysRef = useRef(existingKeys);

  useLayoutEffect(() => {
    keyDraftRef.current = keyDraft;
    tagDraftRef.current = tagDraft;
    entryRef.current = entry;
    existingKeysRef.current = existingKeys;
  }, [entry, existingKeys, keyDraft, tagDraft]);

  if (entry.key !== prevPropKey || resetNonce !== prevResetNonce) {
    setPrevPropKey(entry.key);
    setPrevResetNonce(resetNonce);
    setKeyDraft(entry.key);
    if (resetNonce !== prevResetNonce) {
      setTagDraft("");
    }
  }

  const hasLocalPending =
    tagDraft.trim().length > 0 ||
    (keyDraft.trim().length > 0 && keyDraft.trim() !== entry.key);

  useEffect(() => {
    onPendingChange(entry.id, hasLocalPending);
    return () => {
      onPendingChange(entry.id, false);
    };
  }, [entry.id, hasLocalPending, onPendingChange]);

  // Register synchronous flush handler so Cmd/Ctrl+S or Save commits unblurred
  // key renames and pending tag inputs before uploading.
  useEffect(() => {
    const id = entry.id;
    const map = rowFlushersRef.current;
    map.set(id, (currentMarkdown: string) => {
      let next = currentMarkdown;
      const latestEntry = entryRef.current;
      const pendingTag = tagDraftRef.current.trim();
      if (latestEntry.valueType === "list" && pendingTag) {
        const currentList = Array.isArray(latestEntry.value)
          ? latestEntry.value
          : [];
        if (!currentList.includes(pendingTag)) {
          next = updateFrontmatterPropertyValue(next, latestEntry.id, [
            ...currentList,
            pendingTag,
          ]);
        }
        tagDraftRef.current = "";
        setTagDraft("");
      }

      const pendingKey = keyDraftRef.current.trim();
      if (pendingKey && pendingKey !== latestEntry.key) {
        if (
          isValidPropertyKey(pendingKey) &&
          (canonicalPropertyKey(pendingKey) ===
            canonicalPropertyKey(latestEntry.key) ||
            !existingKeysRef.current.has(canonicalPropertyKey(pendingKey)))
        ) {
          next = renameFrontmatterProperty(next, latestEntry.id, pendingKey);
        } else {
          keyDraftRef.current = latestEntry.key;
          setKeyDraft(latestEntry.key);
        }
      }
      return next;
    });
    return () => {
      map.delete(id);
    };
  }, [entry.id, rowFlushersRef]);

  function commitKeyRename() {
    const trimmed = keyDraft.trim();
    if (!trimmed || trimmed === entry.key) {
      setKeyDraft(entry.key);
      return;
    }
    if (
      !isValidPropertyKey(trimmed) ||
      (canonicalPropertyKey(trimmed) !== canonicalPropertyKey(entry.key) &&
        existingKeys.has(canonicalPropertyKey(trimmed)))
    ) {
      setKeyDraft(entry.key);
      return;
    }
    onRename(entry.id, trimmed);
  }

  function addTagItem(raw: string) {
    const cleaned = raw.trim();
    if (!cleaned) return;
    const currentList = Array.isArray(entry.value) ? entry.value : [];
    if (!currentList.includes(cleaned)) {
      onChangeValue(entry.id, [...currentList, cleaned]);
    }
    setTagDraft("");
  }

  function removeTagItem(index: number) {
    const currentList = Array.isArray(entry.value) ? entry.value : [];
    onChangeValue(
      entry.id,
      currentList.filter((_, idx) => idx !== index),
    );
  }

  return (
    <div
      className="group/prop-row grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1 px-3 py-1.5 transition-colors hover:bg-muted/35 sm:grid-cols-[minmax(124px,168px)_minmax(0,1fr)_auto] sm:items-center sm:gap-2"
      data-property-key={entry.key}
      data-testid={`md-prop-row-${entry.key}`}
    >
      {/* Left column: icon + inline key rename */}
      <div className="flex min-w-0 items-center gap-1.5">
        <PropertyTypeIcon type={entry.valueType} />
        <input
          aria-label={t(m.renamePropertyAria, { name: entry.key })}
          className="h-7 min-w-0 flex-1 rounded bg-transparent px-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/50 focus-visible:bg-card focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-local-text-input="true"
          data-testid={`md-prop-key-${entry.key}`}
          onBlur={commitKeyRename}
          onChange={(event) => setKeyDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") {
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              setKeyDraft(entry.key);
              event.currentTarget.blur();
            }
          }}
          type="text"
          value={keyDraft}
        />
      </div>

      {/* Middle column: typed value editor (spans full row on narrow mobile) */}
      <div className="col-span-2 min-w-0 sm:col-span-1">
        {entry.valueType === "list" ? (
          <div className="flex min-h-7 flex-wrap items-center gap-1 py-0.5">
            {(Array.isArray(entry.value) ? entry.value : []).map(
              (chip, idx) => (
                <span
                  className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/80 bg-card px-2 py-0.5 text-xs text-foreground shadow-2xs"
                  data-testid={`md-prop-chip-${entry.key}`}
                  key={`${chip}-${idx}`}
                >
                  <span className="truncate">{chip}</span>
                  <button
                    aria-label={t(m.removeTagAria, { tag: chip })}
                    className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-voice-risk="never"
                    onClick={() => removeTagItem(idx)}
                    type="button"
                  >
                    <Icon icon={Cancel01Icon} size={11} />
                  </button>
                </span>
              ),
            )}
            <input
              aria-label={t(m.propertyValueAria, { name: entry.key })}
              className="h-6 min-w-[116px] flex-1 rounded bg-transparent px-1.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-local-text-input="true"
              data-testid={`md-prop-tag-input-${entry.key}`}
              onBlur={() => {
                if (tagDraft.trim()) addTagItem(tagDraft);
              }}
              onChange={(event) => setTagDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  return;
                }
                if (event.key === "Enter" || event.key === ",") {
                  event.preventDefault();
                  addTagItem(tagDraft);
                } else if (
                  event.key === "Backspace" &&
                  tagDraft.length === 0 &&
                  Array.isArray(entry.value) &&
                  entry.value.length > 0
                ) {
                  removeTagItem(entry.value.length - 1);
                }
              }}
              placeholder={t(m.tagInputPlaceholder)}
              type="text"
              value={tagDraft}
            />
          </div>
        ) : entry.valueType === "boolean" ? (
          <div className="flex h-7 items-center gap-2 px-1">
            <button
              aria-checked={entry.value === true}
              aria-label={t(m.propertyValueAria, { name: entry.key })}
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                entry.value === true
                  ? "border-primary bg-primary"
                  : "border-border bg-muted"
              }`}
              data-testid={`md-prop-boolean-${entry.key}`}
              onClick={() => onChangeValue(entry.id, entry.value !== true)}
              role="switch"
              type="button"
            >
              <span
                className={`inline-block size-3.5 rounded-full transition-transform ${
                  entry.value === true
                    ? "translate-x-4 bg-primary-foreground"
                    : "translate-x-0.5 bg-foreground/60"
                }`}
              />
            </button>
            <span className="text-xs text-foreground">
              {entry.value === true ? t(m.booleanYes) : t(m.booleanNo)}
            </span>
          </div>
        ) : entry.valueType === "date" ? (
          <input
            aria-label={t(m.propertyValueAria, { name: entry.key })}
            className="h-7 w-full max-w-[172px] rounded bg-transparent px-1.5 text-xs text-foreground transition-colors hover:bg-muted/50 focus-visible:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid={`md-prop-date-${entry.key}`}
            onChange={(event) => onChangeValue(entry.id, event.target.value)}
            type="date"
            value={typeof entry.value === "string" ? entry.value : ""}
          />
        ) : (
          <input
            aria-label={t(m.propertyValueAria, { name: entry.key })}
            className="h-7 w-full min-w-0 rounded bg-transparent px-1.5 text-xs text-foreground placeholder:text-app-placeholder transition-colors hover:bg-muted/50 focus-visible:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid={`md-prop-text-${entry.key}`}
            onChange={(event) =>
              onChangeValue(
                entry.id,
                event.target.value,
                `prop-text:${entry.id}`,
              )
            }
            placeholder={t(m.propertyValuePlaceholder)}
            type="text"
            value={typeof entry.value === "string" ? entry.value : ""}
          />
        )}
      </div>

      {/* Right column: type selector & delete (sits beside key on narrow mobile) */}
      <div className="col-start-2 row-start-1 flex shrink-0 items-center justify-end gap-1 opacity-100 transition-opacity sm:col-start-3 sm:opacity-0 sm:group-hover/prop-row:opacity-100 sm:group-focus-within/prop-row:opacity-100">
        <Select
          aria-label={t(m.propertyTypeAria)}
          className="h-6 px-1.5 text-[11px]"
          onValueChange={(next) => {
            if (
              next === "text" ||
              next === "list" ||
              next === "date" ||
              next === "boolean"
            ) {
              onChangeType(entry.id, next);
            }
          }}
          value={entry.valueType}
          variant="subtle"
        >
          <SelectItem value="text">{t(m.typeText)}</SelectItem>
          <SelectItem value="list">{t(m.typeList)}</SelectItem>
          <SelectItem value="date">{t(m.typeDate)}</SelectItem>
          <SelectItem value="boolean">{t(m.typeBoolean)}</SelectItem>
        </Select>
        <button
          aria-label={t(m.deletePropertyAria, { name: entry.key })}
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid={`md-prop-delete-${entry.key}`}
          data-voice-risk="never"
          onClick={() => onDelete(entry.id)}
          type="button"
        >
          <Icon icon={Delete02Icon} size={13} />
        </button>
      </div>
    </div>
  );
}

function ComplexPropertyRow({
  entry,
  onSwitchToSource,
}: {
  readonly entry: FrontmatterComplexEntry;
  readonly onSwitchToSource: () => void;
}) {
  const t = useT();
  return (
    <div
      className="grid grid-cols-1 gap-1.5 bg-muted/20 px-3 py-2 sm:grid-cols-[minmax(124px,168px)_minmax(0,1fr)_auto] sm:items-center sm:gap-2"
      data-testid={`md-prop-complex-${entry.key}`}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Icon
          className="shrink-0 text-app-warning"
          icon={InformationCircleIcon}
          size={13}
        />
        <span className="truncate text-xs font-medium text-muted-foreground">
          {entry.key}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        {entry.summary ? (
          <span className="truncate font-mono text-[11px] opacity-80">
            {entry.summary}
          </span>
        ) : null}
        <span className="inline-flex shrink-0 items-center rounded bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[11px] text-app-warning">
          {t(m.complexPropertyNotice)}
        </span>
      </div>
      <div className="flex justify-end">
        <button
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onSwitchToSource}
          type="button"
        >
          <Icon icon={SourceCodeIcon} size={12} />
          <span>{t(m.switchToSource)}</span>
        </button>
      </div>
    </div>
  );
}

function AddPropertyRow({
  addError,
  newKey,
  newType,
  onCancel,
  onChangeKey,
  onChangeType,
  onConfirm,
}: {
  readonly addError: string | null;
  readonly newKey: string;
  readonly newType: FrontmatterPropertyType;
  readonly onCancel: () => void;
  readonly onChangeKey: (value: string) => void;
  readonly onChangeType: (value: FrontmatterPropertyType) => void;
  readonly onConfirm: () => void;
}) {
  const t = useT();
  return (
    <div className="space-y-2" data-testid="md-properties-add-form">
      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label={t(m.propertyNamePlaceholder)}
          // eslint-disable-next-line jsx-a11y/no-autofocus -- focused explicitly after clicking Add property
          autoFocus
          className="h-8 min-w-[130px] flex-1 rounded-md border border-input bg-card px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-local-text-input="true"
          data-testid="md-properties-add-name"
          onChange={(event) => onChangeKey(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") {
              event.preventDefault();
              onConfirm();
            } else if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            }
          }}
          placeholder={t(m.propertyNamePlaceholder)}
          type="text"
          value={newKey}
        />
        <Select
          aria-label={t(m.propertyTypeAria)}
          className="h-8 text-xs"
          onValueChange={(next) => {
            if (
              next === "text" ||
              next === "list" ||
              next === "date" ||
              next === "boolean"
            ) {
              onChangeType(next);
            }
          }}
          value={newType}
        >
          <SelectItem value="text">{t(m.typeText)}</SelectItem>
          <SelectItem value="list">{t(m.typeList)}</SelectItem>
          <SelectItem value="date">{t(m.typeDate)}</SelectItem>
          <SelectItem value="boolean">{t(m.typeBoolean)}</SelectItem>
        </Select>
        <Button
          data-testid="md-properties-add-confirm"
          onClick={onConfirm}
          size="compact"
          tone="primary"
        >
          {t(m.confirmAddProperty)}
        </Button>
        <Button onClick={onCancel} size="compact" tone="ghost">
          {t(m.cancel)}
        </Button>
      </div>
      {addError ? (
        <p className="text-xs text-app-danger" role="alert">
          {addError}
        </p>
      ) : null}
    </div>
  );
}
