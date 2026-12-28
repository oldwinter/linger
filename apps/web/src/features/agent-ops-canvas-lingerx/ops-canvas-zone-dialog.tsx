import {
  Alert02Icon,
  BookOpen01Icon,
  Cancel01Icon,
  PlusSignIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import {
  countCodePoints,
  formatOpsCanvasError,
} from "./ops-canvas-handoff-model";
import { truncateCodePoints } from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  CreateOpsCanvasProjectZoneRequest,
  OpsCanvasActionError,
  OpsCanvasProjectedNode,
  OpsCanvasZoneWikiRefInput,
} from "./ops-canvas-types";
import {
  OPS_CANVAS_ZONE_MAX_TITLE_CODEPOINTS,
  OPS_CANVAS_ZONE_MAX_WIKI_REFS,
  OPS_CANVAS_ZONE_PRESET_COLORS,
  generateZoneOperationId,
  nodeToZoneMember,
  validateZoneTitle,
  validateZoneWikiPageKeyClient,
} from "./ops-canvas-zone-model";
import {
  type OpsCanvasZoneWikiCandidate,
  useOpsCanvasZoneWikiCandidates,
} from "./ops-canvas-zone-queries";

export interface OpsCanvasZoneDialogProps {
  readonly tenantId: string;
  readonly projectedNodes: readonly OpsCanvasProjectedNode[];
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly submitting: boolean;
  readonly serverError: OpsCanvasActionError | null;
  readonly onClearServerError: () => void;
  readonly onSubmit: (body: CreateOpsCanvasProjectZoneRequest) => void;
  readonly onCancel: () => void;
}

function ZoneDialogWikiSection({
  atRefLimit,
  isLoading,
  onAddWikiPageKey,
  onPageKeyDraftChange,
  onRemoveWikiPageKey,
  onToggleDocId,
  onTogglePageKeyInput,
  pageKeyDraft,
  pageKeyError,
  pageKeyInputId,
  selectedDocIdSet,
  showPageKeyInput,
  simple,
  wikiCandidates,
  wikiPageKeys,
}: {
  readonly atRefLimit: boolean;
  readonly isLoading: boolean;
  readonly wikiCandidates: readonly OpsCanvasZoneWikiCandidate[];
  readonly selectedDocIdSet: ReadonlySet<string>;
  readonly wikiPageKeys: readonly string[];
  readonly simple: boolean;
  readonly showPageKeyInput: boolean;
  readonly pageKeyInputId: string;
  readonly pageKeyDraft: string;
  readonly pageKeyError: string | null;
  readonly onToggleDocId: (documentId: string) => void;
  readonly onTogglePageKeyInput: () => void;
  readonly onPageKeyDraftChange: (next: string) => void;
  readonly onAddWikiPageKey: () => void;
  readonly onRemoveWikiPageKey: (key: string) => void;
}) {
  const t = useT();

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-app-ink">
          <Icon icon={BookOpen01Icon} size={13} />
          <span>{t(m.zoneWikiSectionLabel)}</span>
        </span>
        <span className="rounded-full border border-border bg-app-surface-soft px-2 py-0.5 text-2xs font-medium text-app-muted">
          {t(m.zoneWikiReadOnlyPill)}
        </span>
      </div>
      <p className="mt-0.5 text-2xs text-app-muted">
        {t(m.zoneWikiLimitHint, { max: OPS_CANVAS_ZONE_MAX_WIKI_REFS })}
      </p>

      <div className="mt-2 max-h-36 space-y-1 overflow-y-auto rounded-xl border border-border bg-app-surface-soft p-2">
        {isLoading ? (
          <p className="px-1 py-1 text-2xs text-app-muted">
            {t(m.zoneWikiLoading)}
          </p>
        ) : wikiCandidates.length === 0 ? (
          <p className="px-1 py-1 text-2xs text-app-muted">
            {t(m.zoneWikiEmpty)}
          </p>
        ) : (
          wikiCandidates.map((doc) => {
            const checked = selectedDocIdSet.has(doc.documentId);
            return (
              <label
                className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-app-hover"
                key={doc.documentId}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <input
                    checked={checked}
                    data-testid={`ops-canvas-zone-wiki-doc-${doc.documentId}`}
                    disabled={!checked && atRefLimit}
                    onChange={() => onToggleDocId(doc.documentId)}
                    type="checkbox"
                  />
                  <span className="truncate text-app-ink">
                    {truncateCodePoints(doc.title, 48)}
                  </span>
                </span>
                <span className="shrink-0 text-2xs text-app-muted">
                  {t(m.zoneWikiReadOnlyPill)}
                </span>
              </label>
            );
          })
        )}
      </div>

      {!simple ? (
        <div className="mt-2">
          <button
            aria-expanded={showPageKeyInput}
            className="inline-flex items-center gap-1 text-2xs font-medium text-app-info hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="ops-canvas-zone-toggle-page-key"
            data-voice-readonly=""
            onClick={onTogglePageKeyInput}
            type="button"
          >
            <Icon icon={PlusSignIcon} size={11} />
            <span>{t(m.zoneWikiPageKeyToggle)}</span>
          </button>
          {showPageKeyInput ? (
            <div className="mt-1.5 space-y-1.5">
              <div className="flex items-center gap-1.5">
                <input
                  className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs text-app-ink placeholder:text-app-placeholder focus:outline-none focus:ring-2 focus:ring-ring"
                  data-testid="ops-canvas-zone-page-key-input"
                  id={pageKeyInputId}
                  onChange={(event) => onPageKeyDraftChange(event.target.value)}
                  placeholder={t(m.zoneWikiPageKeyPlaceholder)}
                  type="text"
                  value={pageKeyDraft}
                />
                <Button
                  data-testid="ops-canvas-zone-page-key-add"
                  data-voice-readonly=""
                  disabled={atRefLimit}
                  onClick={onAddWikiPageKey}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.zoneWikiPageKeyAdd)}
                </Button>
              </div>
              {pageKeyError ? (
                <p
                  className="text-2xs text-(--app-status-danger-text)"
                  data-testid="ops-canvas-zone-page-key-error"
                  role="alert"
                >
                  {pageKeyError}
                </p>
              ) : null}
            </div>
          ) : null}
          {wikiPageKeys.length > 0 ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {wikiPageKeys.map((key) => (
                <span
                  className="inline-flex items-center gap-1 rounded-full border border-border bg-app-surface-soft px-2 py-0.5 font-mono text-2xs text-app-ink"
                  key={key}
                >
                  <span>{key}</span>
                  <button
                    aria-label={t(m.zoneInspectorRemoveWikiPageAria, { key })}
                    className="text-app-muted hover:text-app-ink"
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
        </div>
      ) : null}
    </div>
  );
}

function ZoneDialogMembersSection({
  agents,
  onToggleAgentId,
  onToggleRoomId,
  rooms,
  selectedAgentIdSet,
  selectedRoomIdSet,
  simple,
}: {
  readonly rooms: readonly { readonly id: string; readonly title: string }[];
  readonly agents: readonly { readonly id: string; readonly title: string }[];
  readonly selectedRoomIdSet: ReadonlySet<string>;
  readonly selectedAgentIdSet: ReadonlySet<string>;
  readonly simple: boolean;
  readonly onToggleRoomId: (roomId: string) => void;
  readonly onToggleAgentId: (agentId: string) => void;
}) {
  const t = useT();

  return (
    <div>
      <span className="block text-xs font-medium text-app-ink">
        {t(
          simple
            ? m.zoneMembersSectionLabelEveryday
            : m.zoneMembersSectionLabel,
        )}
      </span>
      <div className="mt-1.5 max-h-36 space-y-1 overflow-y-auto rounded-xl border border-border bg-app-surface-soft p-2">
        {rooms.length === 0 && agents.length === 0 ? (
          <p className="px-1 py-1 text-2xs text-app-muted">
            {t(simple ? m.zoneMembersEmptyEveryday : m.zoneMembersEmpty)}
          </p>
        ) : (
          <>
            {rooms.map((room) => (
              <label
                className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1 text-xs hover:bg-app-hover"
                key={`room:${room.id}`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <input
                    checked={selectedRoomIdSet.has(room.id)}
                    data-testid={`ops-canvas-zone-member-room-${room.id}`}
                    onChange={() => onToggleRoomId(room.id)}
                    type="checkbox"
                  />
                  <span className="truncate text-app-ink">
                    {truncateCodePoints(room.title, 44)}
                  </span>
                </span>
                <span className="shrink-0 text-2xs text-app-muted">
                  {t(m.kindRoom)}
                </span>
              </label>
            ))}
            {agents.map((agent) => (
              <label
                className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1 text-xs hover:bg-app-hover"
                key={`agent:${agent.id}`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <input
                    checked={selectedAgentIdSet.has(agent.id)}
                    data-testid={`ops-canvas-zone-member-agent-${agent.id}`}
                    onChange={() => onToggleAgentId(agent.id)}
                    type="checkbox"
                  />
                  <span className="truncate text-app-ink">
                    {truncateCodePoints(agent.title, 44)}
                  </span>
                </span>
                <span className="shrink-0 text-2xs text-app-muted">
                  {t(simple ? m.kindAgentEveryday : m.kindAgentEngineering)}
                </span>
              </label>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

function ZoneDialogIdentityFields({
  color,
  onColorChange,
  onTitleChange,
  showValidation,
  title,
  titleCodePoints,
  titleInputId,
  titleValidation,
}: {
  readonly titleInputId: string;
  readonly title: string;
  readonly titleCodePoints: number;
  readonly titleValidation: ReturnType<typeof validateZoneTitle>;
  readonly showValidation: boolean;
  readonly color: string;
  readonly onTitleChange: (next: string) => void;
  readonly onColorChange: (hex: string) => void;
}) {
  const t = useT();

  return (
    <>
      <div>
        <div className="flex items-center justify-between gap-2">
          <label
            className="text-xs font-medium text-app-ink"
            htmlFor={titleInputId}
          >
            {t(m.zoneTitleLabel)}
          </label>
          <span
            className={cn(
              "text-2xs tabular-nums",
              titleCodePoints > OPS_CANVAS_ZONE_MAX_TITLE_CODEPOINTS
                ? "text-(--app-status-danger-text)"
                : "text-app-muted",
            )}
          >
            {t(m.zoneTitleCounter, {
              count: titleCodePoints,
              max: OPS_CANVAS_ZONE_MAX_TITLE_CODEPOINTS,
            })}
          </span>
        </div>
        <input
          className="mt-1.5 h-9 w-full rounded-xl border border-border bg-app-surface-soft px-3 text-xs text-app-ink placeholder:text-app-placeholder focus:outline-none focus:ring-2 focus:ring-ring"
          data-testid="ops-canvas-zone-title-input"
          id={titleInputId}
          onChange={(event) => onTitleChange(event.target.value)}
          placeholder={t(m.zoneTitlePlaceholder)}
          type="text"
          value={title}
        />
        {showValidation && !titleValidation.ok ? (
          <p
            className="mt-1 text-2xs text-(--app-status-danger-text)"
            role="alert"
          >
            {titleValidation.error === "too_long"
              ? t(m.zoneTitleTooLongError, {
                  max: OPS_CANVAS_ZONE_MAX_TITLE_CODEPOINTS,
                })
              : t(m.zoneTitleEmptyError)}
          </p>
        ) : null}
      </div>

      <div>
        <span className="block text-xs font-medium text-app-ink">
          {t(m.zoneColorLabel)}
        </span>
        <div className="mt-1.5 flex items-center gap-2">
          {OPS_CANVAS_ZONE_PRESET_COLORS.map((hex) => {
            const selected = color === hex;
            return (
              <button
                aria-label={t(m.zoneColorOptionAria, { color: hex })}
                aria-pressed={selected}
                className={cn(
                  "inline-flex size-7 items-center justify-center rounded-full border transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "border-app-ink ring-2 ring-ring"
                    : "border-border",
                )}
                data-testid={`ops-canvas-zone-color-${hex.slice(1)}`}
                data-voice-readonly=""
                key={hex}
                onClick={() => onColorChange(hex)}
                style={{ backgroundColor: hex }}
                type="button"
              />
            );
          })}
        </div>
      </div>
    </>
  );
}

function ZoneDialogHeader({
  onCancel,
  serverError,
  simple,
  submitting,
}: {
  readonly submitting: boolean;
  readonly simple: boolean;
  readonly serverError: OpsCanvasActionError | null;
  readonly onCancel: () => void;
}) {
  const t = useT();

  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-app-ink">
            {t(m.zoneDialogTitle)}
          </h2>
          <p className="mt-1 flex items-center gap-1.5 text-2xs text-app-muted">
            <Icon
              className="shrink-0 text-app-info"
              icon={Shield01Icon}
              size={12}
            />
            <span>{t(m.zoneOwnerIsolationNote)}</span>
          </p>
        </div>
        <button
          aria-label={t(m.zoneDialogCloseAria)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          data-testid="ops-canvas-zone-dialog-close"
          data-voice-close=""
          disabled={submitting}
          onClick={onCancel}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </div>

      {serverError ? (
        <div
          className="mt-3 flex items-start gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
          data-testid="ops-canvas-zone-dialog-error"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <span className="min-w-0 flex-1 break-words">
            {formatOpsCanvasError(serverError, t, simple)}
          </span>
        </div>
      ) : null}
    </>
  );
}

/**
 * Modal dialog for creating a Project Context Zone with read-only Personal Wiki
 * references, initial Room/Agent members, compliant hex tint swatches, and
 * edit-invalidated `operationId` idempotency.
 */
export function OpsCanvasZoneDialog({
  onCancel,
  onClearServerError,
  onSubmit,
  projectedNodes,
  readOnly,
  serverError,
  simple,
  submitting,
  tenantId,
}: OpsCanvasZoneDialogProps) {
  const t = useT();
  const titleInputId = useId();
  const pageKeyInputId = useId();

  const [title, setTitle] = useState("");
  const [color, setColor] = useState<string>(OPS_CANVAS_ZONE_PRESET_COLORS[0]);
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>([]);
  const [wikiPageKeys, setWikiPageKeys] = useState<string[]>([]);
  const [showPageKeyInput, setShowPageKeyInput] = useState(false);
  const [pageKeyDraft, setPageKeyDraft] = useState("");
  const [pageKeyError, setPageKeyError] = useState<string | null>(null);
  const [selectedRoomIds, setSelectedRoomIds] = useState<string[]>([]);
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([]);
  const [showValidation, setShowValidation] = useState(false);

  // Lazily initialized on submit; regenerated on any field edit and reused on retry.
  const draftOperationIdRef = useRef<string | null>(null);
  const markDraftEdited = () => {
    draftOperationIdRef.current = null;
    if (serverError) onClearServerError();
  };

  const wikiCandidatesQuery = useOpsCanvasZoneWikiCandidates(tenantId, true);
  const wikiCandidates = wikiCandidatesQuery.data ?? [];

  const eligibleMembers = useMemo(() => {
    const rooms: Array<{ readonly id: string; readonly title: string }> = [];
    const agents: Array<{ readonly id: string; readonly title: string }> = [];
    const seenRooms = new Set<string>();
    const seenAgents = new Set<string>();
    for (const entry of projectedNodes) {
      const member = nodeToZoneMember(entry.node);
      if (!member) continue;
      if (member.kind === "room" && !seenRooms.has(member.id)) {
        seenRooms.add(member.id);
        rooms.push({ id: member.id, title: entry.title });
      } else if (member.kind === "agent" && !seenAgents.has(member.id)) {
        seenAgents.add(member.id);
        agents.push({ id: member.id, title: entry.title });
      }
    }
    return { agents, rooms };
  }, [projectedNodes]);

  const selectedDocIdSet = useMemo(
    () => new Set(selectedDocIds),
    [selectedDocIds],
  );
  const selectedRoomIdSet = useMemo(
    () => new Set(selectedRoomIds),
    [selectedRoomIds],
  );
  const selectedAgentIdSet = useMemo(
    () => new Set(selectedAgentIds),
    [selectedAgentIds],
  );

  const titleValidation = validateZoneTitle(title);
  const titleCodePoints = countCodePoints(title);
  const totalSelectedRefs = selectedDocIds.length + wikiPageKeys.length;
  const atRefLimit = totalSelectedRefs >= OPS_CANVAS_ZONE_MAX_WIKI_REFS;

  const toggleDocId = (documentId: string) => {
    markDraftEdited();
    setSelectedDocIds((current) => {
      if (current.includes(documentId)) {
        return current.filter((id) => id !== documentId);
      }
      if (
        current.length + wikiPageKeys.length >=
        OPS_CANVAS_ZONE_MAX_WIKI_REFS
      ) {
        return current;
      }
      return [...current, documentId];
    });
  };

  const handleAddWikiPageKey = () => {
    const checked = validateZoneWikiPageKeyClient(pageKeyDraft);
    if (!checked.ok) {
      setPageKeyError(t(m.zoneWikiPageKeyInvalid));
      return;
    }
    if (wikiPageKeys.includes(checked.canonical)) {
      setPageKeyDraft("");
      setPageKeyError(null);
      return;
    }
    if (totalSelectedRefs >= OPS_CANVAS_ZONE_MAX_WIKI_REFS) {
      return;
    }
    markDraftEdited();
    setWikiPageKeys((current) => [...current, checked.canonical]);
    setPageKeyDraft("");
    setPageKeyError(null);
  };

  const removeWikiPageKey = (key: string) => {
    markDraftEdited();
    setWikiPageKeys((current) => current.filter((item) => item !== key));
  };

  const toggleRoomId = (roomId: string) => {
    markDraftEdited();
    setSelectedRoomIds((current) =>
      current.includes(roomId)
        ? current.filter((id) => id !== roomId)
        : [...current, roomId],
    );
  };

  const toggleAgentId = (agentId: string) => {
    markDraftEdited();
    setSelectedAgentIds((current) =>
      current.includes(agentId)
        ? current.filter((id) => id !== agentId)
        : [...current, agentId],
    );
  };

  const handleSubmit = () => {
    if (readOnly || submitting) return;
    setShowValidation(true);
    if (!titleValidation.ok) return;

    if (!draftOperationIdRef.current) {
      draftOperationIdRef.current = generateZoneOperationId();
    }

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

    onSubmit({
      color,
      memberAgentIds: selectedAgentIds,
      memberRoomIds: selectedRoomIds,
      operationId: draftOperationIdRef.current,
      sharedWikiRefs,
      title: titleValidation.trimmed,
    });
  };

  const handleCancel = () => {
    if (submitting) return;
    onCancel();
  };

  return (
    <dialog
      aria-label={t(m.zoneDialogTitle)}
      aria-modal="true"
      className="fixed inset-0 z-50 m-0 flex h-full w-full max-w-none items-center justify-center border-0 p-4 backdrop-blur-sm"
      data-testid="ops-canvas-zone-create-dialog"
      onCancel={(event) => {
        event.preventDefault();
        handleCancel();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || isImeComposition(event)) return;
        event.preventDefault();
        event.stopPropagation();
        handleCancel();
      }}
      open
      style={{ backgroundColor: "var(--app-overlay)" }}
    >
      <div
        className="w-full max-w-lg overflow-y-auto rounded-2xl border border-border bg-app-surface p-5 text-app-ink shadow-xl"
        style={{ maxHeight: "calc(100vh - 3rem)" }}
      >
        <ZoneDialogHeader
          onCancel={handleCancel}
          serverError={serverError}
          simple={simple}
          submitting={submitting}
        />

        <div className="mt-4 space-y-4">
          <ZoneDialogIdentityFields
            color={color}
            onColorChange={(hex) => {
              markDraftEdited();
              setColor(hex);
            }}
            onTitleChange={(next) => {
              markDraftEdited();
              setTitle(next);
            }}
            showValidation={showValidation}
            title={title}
            titleCodePoints={titleCodePoints}
            titleInputId={titleInputId}
            titleValidation={titleValidation}
          />

          <ZoneDialogWikiSection
            atRefLimit={atRefLimit}
            isLoading={wikiCandidatesQuery.isLoading}
            onAddWikiPageKey={handleAddWikiPageKey}
            onPageKeyDraftChange={(next) => {
              setPageKeyDraft(next);
              setPageKeyError(null);
            }}
            onRemoveWikiPageKey={removeWikiPageKey}
            onToggleDocId={toggleDocId}
            onTogglePageKeyInput={() => setShowPageKeyInput((prev) => !prev)}
            pageKeyDraft={pageKeyDraft}
            pageKeyError={pageKeyError}
            pageKeyInputId={pageKeyInputId}
            selectedDocIdSet={selectedDocIdSet}
            showPageKeyInput={showPageKeyInput}
            simple={simple}
            wikiCandidates={wikiCandidates}
            wikiPageKeys={wikiPageKeys}
          />

          <ZoneDialogMembersSection
            agents={eligibleMembers.agents}
            onToggleAgentId={toggleAgentId}
            onToggleRoomId={toggleRoomId}
            rooms={eligibleMembers.rooms}
            selectedAgentIdSet={selectedAgentIdSet}
            selectedRoomIdSet={selectedRoomIdSet}
            simple={simple}
          />
        </div>

        <div className="mt-5 flex items-center justify-end gap-2 border-t border-border pt-3">
          <Button
            data-testid="ops-canvas-zone-dialog-cancel"
            data-voice-close=""
            disabled={submitting}
            onClick={handleCancel}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.zoneCancel)}
          </Button>
          <Button
            data-testid="ops-canvas-zone-dialog-submit"
            data-voice-risk="confirm"
            disabled={readOnly}
            loading={submitting}
            onClick={handleSubmit}
            size="compact"
            tone="primary"
            type="button"
          >
            {submitting ? t(m.zoneCreateSubmitting) : t(m.zoneCreateSubmit)}
          </Button>
        </div>
      </div>
    </dialog>
  );
}
