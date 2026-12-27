import { Cancel01Icon, UserEdit01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useWikiCollectionPages } from "@/features/wiki/wiki-home-page";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  filterWorkspaceObjects,
  MAX_SPEAKER_NAME_LENGTH,
  type MeetingSpeakerBinding,
  type MeetingTranscriptSegment,
} from "./meeting-workspace-contract";
import { meetingWorkspaceMessages as m } from "./meeting-workspace.messages";

export type SpeakerPopoverScope = "single" | "meeting";

export interface MeetingSpeakerPopoverProps {
  busy?: boolean;
  /** Returns null on success or a localized error message on failure. */
  onAssignSegmentSpeaker: (
    segmentId: string,
    speakerId: string,
  ) => Promise<string | null>;
  onClose: () => void;
  /** Returns null on success or a localized error message on failure. */
  onResetSpeaker: (speakerId: string) => Promise<string | null>;
  /** Returns null on success or a localized error message on failure. */
  onUpsertSpeaker: (input: {
    speakerId: string;
    displayName: string;
    isSelf: boolean;
    wikiContactId?: string;
    contactDocumentId?: string;
  }) => Promise<string | null>;
  returnFocusTo?: HTMLElement | null;
  segment: MeetingTranscriptSegment;
  speakers: readonly MeetingSpeakerBinding[];
  tenantId: string;
}

export function MeetingSpeakerPopover({
  busy = false,
  onAssignSegmentSpeaker,
  onClose,
  onResetSpeaker,
  onUpsertSpeaker,
  returnFocusTo,
  segment,
  speakers,
  tenantId,
}: MeetingSpeakerPopoverProps) {
  const t = useT();
  const collections = useWikiCollectionPages(tenantId);
  const contactPages = collections.of("contacts");

  const safeSpeakers = filterWorkspaceObjects<MeetingSpeakerBinding>(speakers);
  const currentSpeakerId = segment.speaker_id?.trim() || "spk_1";
  const currentBinding = safeSpeakers.find(
    (item) => item.speaker_id === currentSpeakerId,
  );
  const meetingSegmentCount = currentBinding?.segment_count ?? 1;

  const [scope, setScope] = useState<SpeakerPopoverScope>("meeting");
  const [displayName, setDisplayName] = useState(
    currentBinding?.display_name ||
      segment.speaker_name ||
      currentBinding?.fallback_label ||
      currentSpeakerId,
  );
  const [isSelf, setIsSelf] = useState(
    Boolean(currentBinding?.is_self || segment.speaker_is_self),
  );
  const [selectedContactId, setSelectedContactId] = useState(
    currentBinding?.wiki_contact_id ?? segment.wiki_contact_id ?? "",
  );
  const [assignSpeakerId, setAssignSpeakerId] = useState(currentSpeakerId);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const actionInFlightRef = useRef(false);
  const isSelfId = useId();

  useEffect(() => {
    mountedRef.current = true;
    actionInFlightRef.current = false;
    return () => {
      mountedRef.current = false;
      actionInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      returnFocusTo?.focus();
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose, returnFocusTo]);

  function closeWithFocus() {
    onClose();
    returnFocusTo?.focus();
  }

  async function handleSubmit() {
    if (actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    try {
      setErrorMessage(null);
      if (scope === "single") {
        if (!assignSpeakerId.trim()) return;
        const err = await onAssignSegmentSpeaker(
          segment.id,
          assignSpeakerId.trim(),
        );
        if (!mountedRef.current) return;
        if (err) {
          setErrorMessage(err);
          return;
        }
        closeWithFocus();
        return;
      }
      const trimmed = displayName.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_SPEAKER_NAME_LENGTH) {
        setErrorMessage(t(m.speakerNameRequired));
        return;
      }
      const linkedContact = contactPages.find((page) => {
        const pageKey =
          page.from?.find((source) => source.binding_kind === "wiki_page")
            ?.page_key ?? page.id;
        return pageKey === selectedContactId;
      });
      const err = await onUpsertSpeaker({
        speakerId: currentSpeakerId,
        displayName: trimmed,
        isSelf,
        ...(selectedContactId ? { wikiContactId: selectedContactId } : {}),
        ...(linkedContact?.id ? { contactDocumentId: linkedContact.id } : {}),
      });
      if (!mountedRef.current) return;
      if (err) {
        setErrorMessage(err);
        return;
      }
      closeWithFocus();
    } finally {
      actionInFlightRef.current = false;
    }
  }

  async function handleReset() {
    if (actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    try {
      setErrorMessage(null);
      const err = await onResetSpeaker(currentSpeakerId);
      if (!mountedRef.current) return;
      if (err) {
        setErrorMessage(err);
        return;
      }
      closeWithFocus();
    } finally {
      actionInFlightRef.current = false;
    }
  }

  return (
    <div
      aria-label={t(m.speakerPopoverLabel)}
      className="mt-2 w-full max-w-sm rounded-xl border border-app-border bg-app-surface p-3.5 shadow-sm"
      ref={containerRef}
      role="dialog"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-app-ink">
          <Icon icon={UserEdit01Icon} size={14} />
          {t(m.speakerPopoverLabel)}
        </span>
        <button
          aria-label={t(commonMessages.close)}
          className="inline-flex size-6 items-center justify-center rounded-md text-app-muted hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          data-voice-close=""
          onClick={closeWithFocus}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={13} />
        </button>
      </div>

      <div
        aria-label={t(m.speakerScopeLabel)}
        className="mb-3 grid grid-cols-2 gap-1 rounded-lg bg-muted p-0.5"
        role="radiogroup"
      >
        <button
          aria-checked={scope === "single"}
          className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
            scope === "single"
              ? "bg-card text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
          onClick={() => {
            setScope("single");
            setErrorMessage(null);
          }}
          role="radio"
          type="button"
        >
          {t(m.speakerScopeSingle)}
        </button>
        <button
          aria-checked={scope === "meeting"}
          className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
            scope === "meeting"
              ? "bg-card text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
          onClick={() => {
            setScope("meeting");
            setErrorMessage(null);
          }}
          role="radio"
          type="button"
        >
          {t(m.speakerScopeMeeting, { count: meetingSegmentCount })}
        </button>
      </div>

      {scope === "single" ? (
        <div className="space-y-2">
          <label className="block text-xs font-medium text-app-muted">
            {t(m.speakerAssignTargetLabel)}
          </label>
          <Select
            aria-label={t(m.speakerAssignTargetLabel)}
            onValueChange={setAssignSpeakerId}
            value={assignSpeakerId}
          >
            {safeSpeakers.map((speaker) => (
              <SelectItem key={speaker.speaker_id} value={speaker.speaker_id}>
                {speaker.display_name || speaker.fallback_label}
              </SelectItem>
            ))}
          </Select>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1">
            <label className="block text-xs font-medium text-app-muted">
              {t(m.speakerNameLabel)}
            </label>
            <input
              aria-label={t(m.speakerNameLabel)}
              className="ui-field-control w-full px-2.5 text-xs text-foreground placeholder:text-app-placeholder"
              maxLength={MAX_SPEAKER_NAME_LENGTH}
              onChange={(event) => {
                setDisplayName(event.target.value);
                setErrorMessage(null);
              }}
              placeholder={t(m.speakerNamePlaceholder)}
              type="text"
              value={displayName}
            />
          </div>

          <div className="flex items-start gap-2">
            <input
              checked={isSelf}
              className="mt-0.5 size-4 shrink-0 cursor-pointer rounded border-app-border accent-foreground"
              id={isSelfId}
              onChange={(event) => setIsSelf(event.target.checked)}
              type="checkbox"
            />
            <div className="min-w-0 flex-1">
              <label
                className="block cursor-pointer text-xs font-medium text-app-ink"
                htmlFor={isSelfId}
              >
                {t(m.speakerThisIsMeLabel)}
              </label>
              <p className="text-[11px] text-app-muted">
                {t(m.speakerThisIsMeHint)}
              </p>
            </div>
          </div>

          {contactPages.length > 0 ? (
            <div className="space-y-1">
              <label className="block text-xs font-medium text-app-muted">
                {t(m.speakerContactLabel)}
              </label>
              <Select
                aria-label={t(m.speakerContactLabel)}
                onValueChange={setSelectedContactId}
                value={selectedContactId}
              >
                <SelectItem value="">{t(m.speakerContactNone)}</SelectItem>
                {contactPages.map((page) => {
                  const contactPath =
                    page.from?.find(
                      (source) => source.binding_kind === "wiki_page",
                    )?.page_key ?? page.id;
                  return (
                    <SelectItem key={page.id} value={contactPath}>
                      {page.title || contactPath}
                    </SelectItem>
                  );
                })}
              </Select>
            </div>
          ) : null}
        </div>
      )}

      {errorMessage ? (
        <p className="mt-2 text-xs text-app-danger" role="alert">
          {errorMessage}
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-app-border pt-2.5">
        {scope === "meeting" && currentBinding ? (
          <Button
            data-voice-risk="confirm"
            disabled={busy}
            onClick={() => void handleReset()}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(m.speakerResetDefault)}
          </Button>
        ) : (
          <span />
        )}
        <div className="flex items-center gap-1.5">
          <Button
            data-voice-close=""
            disabled={busy}
            onClick={closeWithFocus}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="confirm"
            disabled={busy}
            loading={busy}
            onClick={() => void handleSubmit()}
            size="compact"
            tone="primary"
            type="button"
          >
            {t(m.speakerApplyAction)}
          </Button>
        </div>
      </div>
    </div>
  );
}
