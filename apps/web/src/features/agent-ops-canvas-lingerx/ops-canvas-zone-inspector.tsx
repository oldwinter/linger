import {
  Alert02Icon,
  Archive02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  BookOpen01Icon,
  Cancel01Icon,
  Delete02Icon,
  PauseIcon,
  PlayIcon,
  PlusSignIcon,
  Shield01Icon,
  ViewIcon,
} from "@hugeicons/core-free-icons";
import { useId, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { formatOpsCanvasError } from "./ops-canvas-handoff-model";
import { truncateCodePoints } from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasActionError,
  OpsCanvasProjectZone,
  OpsCanvasProjectedNode,
  OpsCanvasZoneMemberKind,
  OpsCanvasZoneWikiRefInput,
  UpdateOpsCanvasProjectZoneRequest,
} from "./ops-canvas-types";
import {
  OPS_CANVAS_ZONE_MAX_TITLE_CODEPOINTS,
  OPS_CANVAS_ZONE_MAX_WIKI_REFS,
  OPS_CANVAS_ZONE_PRESET_COLORS,
  nodeToZoneMember,
  normalizeZoneColor,
  safeAllZones,
  safeStringList,
  validateZoneTitle,
  validateZoneWikiPageKeyClient,
} from "./ops-canvas-zone-model";
import {
  type OpsCanvasZoneWikiCandidate,
  useOpsCanvasArchivedZones,
  useOpsCanvasZoneWikiCandidates,
} from "./ops-canvas-zone-queries";

export interface OpsCanvasZoneInspectorProps {
  readonly tenantId: string;
  readonly zone: OpsCanvasProjectZone;
  readonly projectedNodes: readonly OpsCanvasProjectedNode[];
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly saving: boolean;
  readonly pausing: boolean;
  readonly resuming: boolean;
  readonly memberBusyKey: string | null;
  readonly serverError: OpsCanvasActionError | null;
  readonly onClearServerError: () => void;
  readonly onSaveZone: (
    zoneId: string,
    patch: UpdateOpsCanvasProjectZoneRequest,
  ) => void;
  readonly onAddMember: (
    zoneId: string,
    member: { readonly kind: OpsCanvasZoneMemberKind; readonly id: string },
  ) => void;
  readonly onRemoveMember: (
    zoneId: string,
    member: { readonly kind: OpsCanvasZoneMemberKind; readonly id: string },
  ) => void;
  readonly onInspectMemberContext: (
    member: { readonly kind: OpsCanvasZoneMemberKind; readonly id: string },
    title: string,
  ) => void;
  readonly onRequestPauseZone: (zone: OpsCanvasProjectZone) => void;
  readonly onResumeZone: (zone: OpsCanvasProjectZone) => void;
  readonly onRequestArchiveZone: (zone: OpsCanvasProjectZone) => void;
  readonly onRequestDeleteZone: (zone: OpsCanvasProjectZone) => void;
  readonly onClose: () => void;
}

interface ZoneMemberListEntry {
  readonly kind: OpsCanvasZoneMemberKind;
  readonly id: string;
  readonly title: string;
}

function ZoneInspectorWikiSection({
  atRefLimit,
  onAddWikiPageKey,
  onPageKeyDraftChange,
  onRemoveWikiPageKey,
  onSaveRefs,
  onToggleDocId,
  pageKeyDraft,
  pageKeyError,
  readOnly,
  refsDirty,
  saving,
  selectedDocIdSet,
  selectedDocIds,
  simple,
  wikiCandidates,
  wikiPageKeys,
  zone,
}: {
  readonly zone: OpsCanvasProjectZone;
  readonly wikiCandidates: readonly OpsCanvasZoneWikiCandidate[];
  readonly selectedDocIds: readonly string[];
  readonly selectedDocIdSet: ReadonlySet<string>;
  readonly wikiPageKeys: readonly string[];
  readonly atRefLimit: boolean;
  readonly refsDirty: boolean;
  readonly saving: boolean;
  readonly readOnly: boolean;
  readonly simple: boolean;
  readonly pageKeyDraft: string;
  readonly pageKeyError: string | null;
  readonly onToggleDocId: (documentId: string) => void;
  readonly onPageKeyDraftChange: (next: string) => void;
  readonly onAddWikiPageKey: () => void;
  readonly onRemoveWikiPageKey: (key: string) => void;
  readonly onSaveRefs: () => void;
}) {
  const t = useT();

  const candidateDocIdSet = useMemo(
    () => new Set(wikiCandidates.map((doc) => doc.documentId)),
    [wikiCandidates],
  );
  const mountedDocTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ref of zone.sharedWikiRefs) {
      if (ref.kind === "document" && ref.documentId) {
        map.set(ref.documentId, ref.title || ref.documentId);
      }
    }
    return map;
  }, [zone.sharedWikiRefs]);
  const unlistedSelectedDocIds = useMemo(
    () => selectedDocIds.filter((docId) => !candidateDocIdSet.has(docId)),
    [candidateDocIdSet, selectedDocIds],
  );

  return (
    <section className="mt-3 space-y-2 border-t border-border pt-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-app-ink">
          <Icon icon={BookOpen01Icon} size={13} />
          <span>{t(m.zoneWikiSectionLabel)}</span>
        </h3>
        <span className="rounded-full border border-border bg-app-surface-soft px-2 py-0.5 text-2xs font-medium text-app-muted">
          {t(m.zoneWikiReadOnlyPill)}
        </span>
      </div>

      <ul className="space-y-1">
        {zone.sharedWikiRefs.length === 0 ? (
          <li className="text-2xs text-app-muted">{t(m.zoneWikiEmpty)}</li>
        ) : (
          zone.sharedWikiRefs.map((ref) => (
            <li
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-app-surface-soft px-2.5 py-1.5 text-2xs"
              key={ref.refId}
            >
              <span className="truncate font-medium text-app-ink">
                {truncateCodePoints(ref.title, 34)}
              </span>
              <span className="shrink-0 text-app-muted">
                {t(m.zoneWikiReadOnlyPill)}
              </span>
            </li>
          ))
        )}
      </ul>

      {!readOnly ? (
        <div className="space-y-1.5">
          {wikiCandidates.length > 0 ? (
            <div className="max-h-28 space-y-1 overflow-y-auto rounded-xl border border-border bg-app-surface-soft p-1.5">
              {wikiCandidates.map((doc) => {
                const checked = selectedDocIdSet.has(doc.documentId);
                return (
                  <label
                    className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-2xs hover:bg-app-hover"
                    key={doc.documentId}
                  >
                    <input
                      checked={checked}
                      disabled={!checked && atRefLimit}
                      onChange={() => onToggleDocId(doc.documentId)}
                      type="checkbox"
                    />
                    <span className="truncate text-app-ink">
                      {truncateCodePoints(doc.title, 36)}
                    </span>
                  </label>
                );
              })}
            </div>
          ) : null}

          {unlistedSelectedDocIds.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {unlistedSelectedDocIds.map((docId) => (
                <span
                  className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-app-surface-soft px-2 py-0.5 text-2xs text-app-ink"
                  data-testid={`ops-canvas-zone-inspector-unlisted-doc-${docId}`}
                  key={docId}
                >
                  <span className="truncate">
                    {truncateCodePoints(
                      mountedDocTitleById.get(docId) ?? docId,
                      30,
                    )}
                  </span>
                  <button
                    aria-label={t(m.zoneInspectorRemoveDocAria, {
                      doc: mountedDocTitleById.get(docId) ?? docId,
                    })}
                    className="shrink-0 text-app-muted hover:text-app-ink"
                    data-testid={`ops-canvas-zone-inspector-remove-doc-${docId}`}
                    data-voice-risk="never"
                    onClick={() => onToggleDocId(docId)}
                    title={t(m.zoneInspectorRemoveDocAria, {
                      doc: mountedDocTitleById.get(docId) ?? docId,
                    })}
                    type="button"
                  >
                    <Icon icon={Cancel01Icon} size={10} />
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          {!simple ? (
            <div className="space-y-1">
              <div className="flex items-center gap-1.5">
                <input
                  aria-label={t(m.zoneWikiPageKeyToggle)}
                  className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-app-surface-soft px-2 text-2xs text-app-ink placeholder:text-app-placeholder focus:outline-none focus:ring-2 focus:ring-ring"
                  data-testid="ops-canvas-zone-inspector-page-key-input"
                  onChange={(event) => onPageKeyDraftChange(event.target.value)}
                  placeholder={t(m.zoneWikiPageKeyPlaceholder)}
                  type="text"
                  value={pageKeyDraft}
                />
                <Button
                  aria-label={t(m.zoneWikiPageKeyAdd)}
                  data-testid="ops-canvas-zone-inspector-page-key-add"
                  data-voice-readonly=""
                  disabled={atRefLimit}
                  onClick={onAddWikiPageKey}
                  size="compact"
                  title={t(m.zoneWikiPageKeyAdd)}
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={PlusSignIcon} size={11} />
                </Button>
              </div>
              {pageKeyError ? (
                <p className="text-2xs text-(--app-status-danger-text)">
                  {pageKeyError}
                </p>
              ) : null}
            </div>
          ) : null}

          {wikiPageKeys.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {wikiPageKeys.map((key) => (
                <span
                  className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-app-surface-soft px-2 py-0.5 font-mono text-2xs text-app-ink"
                  data-testid={`ops-canvas-zone-inspector-page-key-${key}`}
                  key={key}
                >
                  <span className="truncate">{key}</span>
                  <button
                    aria-label={t(m.zoneInspectorRemoveWikiPageAria, { key })}
                    className="shrink-0 text-app-muted hover:text-app-ink"
                    data-testid={`ops-canvas-zone-inspector-remove-page-key-${key}`}
                    data-voice-risk="never"
                    onClick={() => onRemoveWikiPageKey(key)}
                    title={t(m.zoneInspectorRemoveWikiPageAria, { key })}
                    type="button"
                  >
                    <Icon icon={Cancel01Icon} size={10} />
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          {refsDirty ? (
            <Button
              className="w-full"
              data-testid="ops-canvas-zone-inspector-save-refs"
              data-voice-risk="confirm"
              loading={saving}
              onClick={onSaveRefs}
              size="compact"
              tone="primary"
              type="button"
            >
              {saving ? t(m.zoneInspectorSaving) : t(m.zoneInspectorSaveRefs)}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function ZoneInspectorMembersSection({
  availableNonMembers,
  currentMembers,
  memberBusyKey,
  onAddMember,
  onInspectMemberContext,
  onRemoveMember,
  readOnly,
  simple,
  zoneId,
}: {
  readonly zoneId: string;
  readonly currentMembers: readonly ZoneMemberListEntry[];
  readonly availableNonMembers: readonly ZoneMemberListEntry[];
  readonly memberBusyKey: string | null;
  readonly readOnly: boolean;
  readonly simple: boolean;
  readonly onAddMember: (
    zoneId: string,
    member: { readonly kind: OpsCanvasZoneMemberKind; readonly id: string },
  ) => void;
  readonly onRemoveMember: (
    zoneId: string,
    member: { readonly kind: OpsCanvasZoneMemberKind; readonly id: string },
  ) => void;
  readonly onInspectMemberContext: (
    member: { readonly kind: OpsCanvasZoneMemberKind; readonly id: string },
    title: string,
  ) => void;
}) {
  const t = useT();

  return (
    <section className="mt-3 space-y-2 border-t border-border pt-3">
      <h3 className="text-xs font-semibold text-app-ink">
        {t(m.zoneInspectorMembersTitle, { count: currentMembers.length })}
      </h3>
      {currentMembers.length === 0 ? (
        <p className="text-2xs text-app-muted">
          {t(
            simple
              ? m.zoneInspectorNoMembersEveryday
              : m.zoneInspectorNoMembers,
          )}
        </p>
      ) : (
        <ul className="space-y-1.5">
          {currentMembers.map((member) => {
            const key = `${member.kind}:${member.id}`;
            const busy = memberBusyKey === `${zoneId}:${key}`;
            return (
              <li
                className="flex items-center justify-between gap-1.5 rounded-xl border border-border bg-app-surface-soft px-2.5 py-1.5 text-2xs"
                data-testid={`ops-canvas-zone-member-row-${member.kind}-${member.id}`}
                key={key}
              >
                <span className="min-w-0 flex-1 truncate font-medium text-app-ink">
                  {truncateCodePoints(member.title, 22)}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    aria-label={t(m.zoneInspectorInspectMemberContextAria, {
                      member: member.title,
                    })}
                    className="inline-flex size-6 items-center justify-center rounded-md text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid={`ops-canvas-zone-inspect-context-${member.kind}-${member.id}`}
                    data-voice-readonly=""
                    onClick={() =>
                      onInspectMemberContext(
                        { id: member.id, kind: member.kind },
                        member.title,
                      )
                    }
                    title={t(m.zoneInspectorInspectMemberContextAria, {
                      member: member.title,
                    })}
                    type="button"
                  >
                    <Icon icon={ViewIcon} size={12} />
                  </button>
                  {!readOnly ? (
                    <button
                      aria-label={t(m.zoneInspectorRevokeMemberAria, {
                        member: member.title,
                      })}
                      className="rounded-md px-1.5 py-0.5 font-medium text-(--app-status-danger-text) hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid={`ops-canvas-zone-remove-member-${member.kind}-${member.id}`}
                      data-voice-risk="never"
                      disabled={busy}
                      onClick={() =>
                        onRemoveMember(zoneId, {
                          id: member.id,
                          kind: member.kind,
                        })
                      }
                      type="button"
                    >
                      {t(m.zoneInspectorRemoveMemberAction)}
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {!readOnly && availableNonMembers.length > 0 ? (
        <div className="space-y-1 pt-1">
          <p className="text-2xs font-medium text-app-muted">
            {t(m.zoneInspectorAddMemberLabel)}
          </p>
          <div className="max-h-28 space-y-1 overflow-y-auto">
            {availableNonMembers.map((member) => {
              const key = `${member.kind}:${member.id}`;
              const busy = memberBusyKey === `${zoneId}:${key}`;
              return (
                <div
                  className="flex items-center justify-between gap-2 rounded-lg border border-border bg-app-surface px-2 py-1 text-2xs"
                  key={key}
                >
                  <span className="min-w-0 flex-1 truncate text-app-ink">
                    {truncateCodePoints(member.title, 26)}
                  </span>
                  <button
                    aria-label={t(m.zoneInspectorMountMemberAria, {
                      member: member.title,
                    })}
                    className="shrink-0 rounded-md border border-border bg-app-surface-soft px-2 py-0.5 font-medium text-app-ink hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid={`ops-canvas-zone-add-member-${member.kind}-${member.id}`}
                    data-voice-risk="confirm"
                    disabled={busy}
                    onClick={() =>
                      onAddMember(zoneId, {
                        id: member.id,
                        kind: member.kind,
                      })
                    }
                    type="button"
                  >
                    {t(m.zoneInspectorAddMemberAction)}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function ZoneInspectorArchivedSection({
  archivedExpanded,
  archivedZones,
  isLoading,
  onRequestArchiveZone,
  onRequestDeleteZone,
  onToggleArchived,
  zone,
}: {
  readonly zone: OpsCanvasProjectZone;
  readonly archivedExpanded: boolean;
  readonly isLoading: boolean;
  readonly archivedZones: readonly OpsCanvasProjectZone[];
  readonly onToggleArchived: () => void;
  readonly onRequestArchiveZone: (zone: OpsCanvasProjectZone) => void;
  readonly onRequestDeleteZone: (zone: OpsCanvasProjectZone) => void;
}) {
  const t = useT();

  return (
    <div className="mt-4 space-y-3 border-t border-border pt-3">
      <Button
        className="w-full"
        data-testid="ops-canvas-zone-inspector-archive"
        data-voice-risk="never"
        onClick={() => onRequestArchiveZone(zone)}
        size="compact"
        tone="danger"
        type="button"
      >
        <Icon icon={Archive02Icon} size={13} />
        <span>{t(m.zoneArchiveAction)}</span>
      </Button>

      <div className="border-t border-border pt-2.5">
        <button
          aria-expanded={archivedExpanded}
          className="flex w-full items-center justify-between gap-2 text-xs font-medium text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-zone-archived-toggle"
          data-voice-risk="never"
          onClick={onToggleArchived}
          type="button"
        >
          <span>{t(m.zoneInspectorArchivedToggle)}</span>
          <Icon
            icon={archivedExpanded ? ArrowDown01Icon : ArrowRight01Icon}
            size={13}
          />
        </button>
        {archivedExpanded ? (
          <div
            className="mt-2 space-y-1.5"
            data-testid="ops-canvas-zone-archived-list"
          >
            {isLoading ? (
              <p className="text-2xs text-app-muted">
                {t(m.zoneInspectorArchivedLoading)}
              </p>
            ) : archivedZones.length === 0 ? (
              <p className="text-2xs text-app-muted">
                {t(m.zoneInspectorArchivedEmpty)}
              </p>
            ) : (
              archivedZones.map((archived) => (
                <div
                  className="flex items-center justify-between gap-2 rounded-xl border border-border bg-app-surface-soft px-2.5 py-2 text-2xs"
                  data-testid={`ops-canvas-zone-archived-row-${archived.zoneId}`}
                  key={archived.zoneId}
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-app-ink">
                      {truncateCodePoints(archived.title, 28)}
                    </p>
                    <p className="text-app-muted tabular-nums">
                      {t(m.zoneInspectorArchivedSlots)}
                    </p>
                  </div>
                  <button
                    aria-label={t(m.zoneInspectorDeleteArchivedAria, {
                      zone: archived.title || archived.zoneId,
                    })}
                    className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-app-muted hover:bg-app-hover hover:text-(--app-status-danger-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid={`ops-canvas-zone-delete-${archived.zoneId}`}
                    data-voice-risk="never"
                    onClick={() => onRequestDeleteZone(archived)}
                    title={t(m.zoneInspectorDeleteArchivedAria, {
                      zone: archived.title || archived.zoneId,
                    })}
                    type="button"
                  >
                    <Icon icon={Delete02Icon} size={13} />
                  </button>
                </div>
              ))
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ZoneInspectorIdentitySection({
  colorDraft,
  onColorChange,
  onSaveMeta,
  onTitleChange,
  saving,
  titleCanSave,
  titleDraft,
  titleId,
}: {
  readonly titleId: string;
  readonly titleDraft: string;
  readonly colorDraft: string;
  readonly titleCanSave: boolean;
  readonly saving: boolean;
  readonly onTitleChange: (next: string) => void;
  readonly onColorChange: (hex: string) => void;
  readonly onSaveMeta: () => void;
}) {
  const t = useT();

  return (
    <div className="mt-3 space-y-2 border-t border-border pt-3">
      <label
        className="block text-xs font-medium text-app-ink"
        htmlFor={titleId}
      >
        {t(m.zoneTitleLabel)}
      </label>
      <div className="flex items-center gap-1.5">
        <input
          className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs text-app-ink focus:outline-none focus:ring-2 focus:ring-ring"
          data-testid="ops-canvas-zone-inspector-title-input"
          id={titleId}
          maxLength={OPS_CANVAS_ZONE_MAX_TITLE_CODEPOINTS * 2}
          onChange={(event) => onTitleChange(event.target.value)}
          type="text"
          value={titleDraft}
        />
        <Button
          data-testid="ops-canvas-zone-inspector-save-title"
          data-voice-risk="confirm"
          disabled={!titleCanSave}
          loading={saving}
          onClick={onSaveMeta}
          size="compact"
          tone="secondary"
          type="button"
        >
          {saving ? t(m.zoneInspectorSaving) : t(m.zoneInspectorSaveTitle)}
        </Button>
      </div>
      <div className="flex items-center gap-1.5 pt-1">
        {OPS_CANVAS_ZONE_PRESET_COLORS.map((hex) => (
          <button
            aria-label={t(m.zoneColorOptionAria, { color: hex })}
            aria-pressed={colorDraft === hex}
            className={cn(
              "size-5 rounded-full border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              colorDraft === hex
                ? "border-app-ink ring-2 ring-ring"
                : "border-border",
            )}
            data-voice-readonly=""
            key={hex}
            onClick={() => onColorChange(hex)}
            style={{ backgroundColor: hex }}
            type="button"
          />
        ))}
      </div>
    </div>
  );
}

function ZoneInspectorHeaderAndLifecycle({
  onClose,
  onRequestPauseZone,
  onResumeZone,
  pausing,
  readOnly,
  resuming,
  serverError,
  simple,
  zone,
}: {
  readonly zone: OpsCanvasProjectZone;
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly pausing: boolean;
  readonly resuming: boolean;
  readonly serverError: OpsCanvasActionError | null;
  readonly onClose: () => void;
  readonly onRequestPauseZone: (zone: OpsCanvasProjectZone) => void;
  readonly onResumeZone: (zone: OpsCanvasProjectZone) => void;
}) {
  const t = useT();

  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-app-ink">
              {t(m.zoneInspectorTitle)}
            </h2>
            <StatusPill tone={zone.paused ? "warning" : "success"}>
              {t(zone.paused ? m.zoneStatusPaused : m.zoneStatusActive)}
            </StatusPill>
          </div>
          <p className="mt-1 text-2xs text-app-muted tabular-nums">
            {t(m.zoneMountedSlotsBadge, { count: zone.mountedSlotCount })}
          </p>
        </div>
        <button
          aria-label={t(m.zoneInspectorCloseAria)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-zone-inspector-close"
          data-voice-close=""
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </div>

      {serverError ? (
        <div
          className="mt-3 flex items-start gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
          data-testid="ops-canvas-zone-inspector-error"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <span className="min-w-0 flex-1 break-words">
            {formatOpsCanvasError(serverError, t, simple)}
          </span>
        </div>
      ) : null}

      <div className="mt-3 rounded-xl border border-border bg-app-surface-soft p-3 text-xs">
        <p className="flex items-start gap-1.5 text-2xs leading-4 text-app-muted">
          <Icon
            className="mt-0.5 shrink-0 text-app-info"
            icon={Shield01Icon}
            size={12}
          />
          <span>{t(m.zoneOwnerIsolationNote)}</span>
        </p>
        {!readOnly ? (
          <div className="mt-2.5 flex items-center gap-2">
            {zone.paused ? (
              <Button
                className="w-full"
                data-testid="ops-canvas-zone-inspector-resume"
                data-voice-risk="confirm"
                loading={resuming}
                onClick={() => onResumeZone(zone)}
                size="compact"
                tone="primary"
                type="button"
              >
                <Icon icon={PlayIcon} size={12} />
                <span>{t(m.zoneResumeAction)}</span>
              </Button>
            ) : (
              <Button
                className="w-full"
                data-testid="ops-canvas-zone-inspector-pause"
                data-voice-risk="never"
                loading={pausing}
                onClick={() => onRequestPauseZone(zone)}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={PauseIcon} size={12} />
                <span>{t(m.zonePauseAction)}</span>
              </Button>
            )}
          </div>
        ) : null}
      </div>
    </>
  );
}

interface InitialZoneRefs {
  readonly docIds: string[];
  readonly docIdSet: ReadonlySet<string>;
  readonly pageKeys: string[];
  readonly pageKeySet: ReadonlySet<string>;
}

function extractInitialZoneRefs(zone: OpsCanvasProjectZone): InitialZoneRefs {
  const docIds: string[] = [];
  const pageKeys: string[] = [];
  for (const ref of zone.sharedWikiRefs) {
    if (ref.kind === "document" && ref.documentId) {
      docIds.push(ref.documentId);
    } else if (ref.kind === "wiki_page" && ref.wikiPageKey) {
      pageKeys.push(ref.wikiPageKey);
    }
  }
  return {
    docIdSet: new Set(docIds),
    docIds,
    pageKeySet: new Set(pageKeys),
    pageKeys,
  };
}

function sameZoneRefLists(
  docIds: readonly string[],
  pageKeys: readonly string[],
  initial: InitialZoneRefs,
): boolean {
  return (
    docIds.length === initial.docIds.length &&
    docIds.every((id) => initial.docIdSet.has(id)) &&
    pageKeys.length === initial.pageKeys.length &&
    pageKeys.every((key) => initial.pageKeySet.has(key))
  );
}

function buildZoneMemberLists(
  zone: OpsCanvasProjectZone,
  projectedNodes: readonly OpsCanvasProjectedNode[],
): {
  readonly currentMembers: ZoneMemberListEntry[];
  readonly availableNonMembers: ZoneMemberListEntry[];
} {
  const titleByKey = new Map<string, string>();
  for (const entry of projectedNodes) {
    const member = nodeToZoneMember(entry.node);
    if (!member) continue;
    const key = `${member.kind}:${member.id}`;
    if (!titleByKey.has(key)) titleByKey.set(key, entry.title);
  }
  const currentMembers: ZoneMemberListEntry[] = [];
  for (const roomId of safeStringList(zone.memberRoomIds)) {
    currentMembers.push({
      id: roomId,
      kind: "room",
      title: titleByKey.get(`room:${roomId}`) ?? roomId,
    });
  }
  for (const agentId of safeStringList(zone.memberAgentIds)) {
    currentMembers.push({
      id: agentId,
      kind: "agent",
      title: titleByKey.get(`agent:${agentId}`) ?? agentId,
    });
  }
  const memberKeys = new Set(
    currentMembers.map((entry) => `${entry.kind}:${entry.id}`),
  );
  const seen = new Set<string>();
  const availableNonMembers: ZoneMemberListEntry[] = [];
  for (const entry of projectedNodes) {
    const member = nodeToZoneMember(entry.node);
    if (!member) continue;
    const key = `${member.kind}:${member.id}`;
    if (memberKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    availableNonMembers.push({
      id: member.id,
      kind: member.kind,
      title: entry.title,
    });
  }
  return { availableNonMembers, currentMembers };
}

/**
 * Right-side inspector panel for a Project Context Zone: editable title/color,
 * owner-isolated Pause/Resume, read-only Wiki ref editor, keyboard-accessible
 * dynamic member mount/revoke + context inspection, Safe Archive, and lazy
 * Archived Zones list with permanent Delete.
 */
export function OpsCanvasZoneInspector({
  memberBusyKey,
  onAddMember,
  onClearServerError,
  onClose,
  onInspectMemberContext,
  onRemoveMember,
  onRequestArchiveZone,
  onRequestDeleteZone,
  onRequestPauseZone,
  onResumeZone,
  onSaveZone,
  pausing,
  projectedNodes,
  readOnly,
  resuming,
  saving,
  serverError,
  simple,
  tenantId,
  zone,
}: OpsCanvasZoneInspectorProps) {
  const t = useT();
  const titleId = useId();
  const initialColor = normalizeZoneColor(zone.color);

  const initialRefs = useMemo(() => extractInitialZoneRefs(zone), [zone]);

  const [metaDraft, setMetaDraft] = useState<{
    readonly title: string;
    readonly color: string;
  } | null>(null);
  const [refsDraft, setRefsDraft] = useState<{
    readonly docIds: string[];
    readonly pageKeys: string[];
  } | null>(null);
  const [pageKeyDraft, setPageKeyDraft] = useState("");
  const [pageKeyError, setPageKeyError] = useState<string | null>(null);
  const [archivedExpanded, setArchivedExpanded] = useState(false);

  const serverSignature = useMemo(
    () =>
      JSON.stringify({
        color: initialColor,
        docs: initialRefs.docIds,
        keys: initialRefs.pageKeys,
        title: zone.title,
      }),
    [initialColor, initialRefs.docIds, initialRefs.pageKeys, zone.title],
  );
  const [syncedSignature, setSyncedSignature] = useState(serverSignature);
  if (syncedSignature !== serverSignature) {
    setSyncedSignature(serverSignature);
    if (
      metaDraft &&
      metaDraft.title.trim() === zone.title.trim() &&
      metaDraft.color === initialColor
    ) {
      setMetaDraft(null);
    }
    if (
      refsDraft &&
      sameZoneRefLists(refsDraft.docIds, refsDraft.pageKeys, initialRefs)
    ) {
      setRefsDraft(null);
    }
  }

  const titleDraft = metaDraft ? metaDraft.title : zone.title;
  const colorDraft = metaDraft ? metaDraft.color : initialColor;
  const selectedDocIds = refsDraft ? refsDraft.docIds : initialRefs.docIds;
  const wikiPageKeys = refsDraft ? refsDraft.pageKeys : initialRefs.pageKeys;

  const wikiCandidatesQuery = useOpsCanvasZoneWikiCandidates(
    tenantId,
    !readOnly,
  );
  const wikiCandidates = wikiCandidatesQuery.data ?? [];

  const archivedZonesQuery = useOpsCanvasArchivedZones(
    tenantId,
    archivedExpanded,
  );
  const archivedZones = useMemo(
    () =>
      safeAllZones(archivedZonesQuery.data?.zones).filter((item) =>
        Boolean(item.archivedAt),
      ),
    [archivedZonesQuery.data?.zones],
  );

  const selectedDocIdSet = useMemo(
    () => new Set(selectedDocIds),
    [selectedDocIds],
  );

  const { availableNonMembers, currentMembers } = useMemo(
    () => buildZoneMemberLists(zone, projectedNodes),
    [projectedNodes, zone],
  );

  const titleCheck = validateZoneTitle(titleDraft);
  const titleDirty =
    titleCheck.trimmed !== zone.title.trim() || colorDraft !== initialColor;
  const refsDirty = !sameZoneRefLists(
    selectedDocIds,
    wikiPageKeys,
    initialRefs,
  );
  const atRefLimit =
    selectedDocIds.length + wikiPageKeys.length >=
    OPS_CANVAS_ZONE_MAX_WIKI_REFS;

  const handleSaveMeta = () => {
    if (readOnly || saving || !titleCheck.ok || !titleDirty) return;
    onClearServerError();
    onSaveZone(zone.zoneId, {
      color: colorDraft,
      title: titleCheck.trimmed,
    });
  };

  const handleSaveRefs = () => {
    if (readOnly || saving || !refsDirty) return;
    onClearServerError();
    const sharedWikiRefs: OpsCanvasZoneWikiRefInput[] = [
      ...selectedDocIds.map((documentId) => ({
        documentId,
        kind: "document" as const,
      })),
      ...wikiPageKeys.map((wikiPageKey) => ({
        kind: "wiki_page" as const,
        wikiPageKey,
      })),
    ];
    onSaveZone(zone.zoneId, { sharedWikiRefs });
  };

  const handleAddWikiPageKey = () => {
    const checked = validateZoneWikiPageKeyClient(pageKeyDraft);
    if (!checked.ok) {
      setPageKeyError(t(m.zoneWikiPageKeyInvalid));
      return;
    }
    if (!wikiPageKeys.includes(checked.canonical) && !atRefLimit) {
      const nextKeys = [...wikiPageKeys, checked.canonical];
      setRefsDraft({ docIds: [...selectedDocIds], pageKeys: nextKeys });
    }
    setPageKeyDraft("");
    setPageKeyError(null);
  };

  const handleRemoveWikiPageKey = (key: string) => {
    const nextKeys = wikiPageKeys.filter((item) => item !== key);
    setRefsDraft(
      sameZoneRefLists(selectedDocIds, nextKeys, initialRefs)
        ? null
        : { docIds: [...selectedDocIds], pageKeys: nextKeys },
    );
  };

  const handleToggleDocId = (documentId: string) => {
    const nextDocs = selectedDocIds.includes(documentId)
      ? selectedDocIds.filter((id) => id !== documentId)
      : [...selectedDocIds, documentId];
    setRefsDraft(
      sameZoneRefLists(nextDocs, wikiPageKeys, initialRefs)
        ? null
        : { docIds: nextDocs, pageKeys: [...wikiPageKeys] },
    );
  };

  const updateMetaDraft = (nextTitle: string, nextColor: string) => {
    if (nextTitle.trim() === zone.title.trim() && nextColor === initialColor) {
      setMetaDraft(null);
    } else {
      setMetaDraft({ color: nextColor, title: nextTitle });
    }
  };

  return (
    <aside
      aria-label={t(m.zoneInspectorTitle)}
      className="absolute right-4 top-16 z-40 w-80 max-w-[calc(100%-2rem)] overflow-y-auto rounded-2xl border border-border bg-app-surface/95 p-4 text-app-ink shadow-xl backdrop-blur-md"
      data-testid="ops-canvas-zone-inspector"
      style={{ maxHeight: "calc(100% - 8.5rem)" }}
    >
      <ZoneInspectorHeaderAndLifecycle
        onClose={onClose}
        onRequestPauseZone={onRequestPauseZone}
        onResumeZone={onResumeZone}
        pausing={pausing}
        readOnly={readOnly}
        resuming={resuming}
        serverError={serverError}
        simple={simple}
        zone={zone}
      />

      {!readOnly ? (
        <ZoneInspectorIdentitySection
          colorDraft={colorDraft}
          onColorChange={(nextColor) => updateMetaDraft(titleDraft, nextColor)}
          onSaveMeta={handleSaveMeta}
          onTitleChange={(next) => {
            updateMetaDraft(next, colorDraft);
            if (serverError) onClearServerError();
          }}
          saving={saving}
          titleCanSave={titleCheck.ok && titleDirty}
          titleDraft={titleDraft}
          titleId={titleId}
        />
      ) : null}

      <ZoneInspectorWikiSection
        atRefLimit={atRefLimit}
        onAddWikiPageKey={handleAddWikiPageKey}
        onPageKeyDraftChange={(next) => {
          setPageKeyDraft(next);
          setPageKeyError(null);
        }}
        onRemoveWikiPageKey={handleRemoveWikiPageKey}
        onSaveRefs={handleSaveRefs}
        onToggleDocId={handleToggleDocId}
        pageKeyDraft={pageKeyDraft}
        pageKeyError={pageKeyError}
        readOnly={readOnly}
        refsDirty={refsDirty}
        saving={saving}
        selectedDocIdSet={selectedDocIdSet}
        selectedDocIds={selectedDocIds}
        simple={simple}
        wikiCandidates={wikiCandidates}
        wikiPageKeys={wikiPageKeys}
        zone={zone}
      />

      <ZoneInspectorMembersSection
        availableNonMembers={availableNonMembers}
        currentMembers={currentMembers}
        memberBusyKey={memberBusyKey}
        onAddMember={onAddMember}
        onInspectMemberContext={onInspectMemberContext}
        onRemoveMember={onRemoveMember}
        readOnly={readOnly}
        simple={simple}
        zoneId={zone.zoneId}
      />

      {!readOnly ? (
        <ZoneInspectorArchivedSection
          archivedExpanded={archivedExpanded}
          archivedZones={archivedZones}
          isLoading={archivedZonesQuery.isLoading}
          onRequestArchiveZone={onRequestArchiveZone}
          onRequestDeleteZone={onRequestDeleteZone}
          onToggleArchived={() => setArchivedExpanded((prev) => !prev)}
          zone={zone}
        />
      ) : null}
    </aside>
  );
}
