import {
  Copy01Icon,
  Download04Icon,
  LockIcon,
  ShieldCheckIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { Select, SelectItem } from "@/components/ui/select";
import { triggerArtifactDownload } from "@/features/rooms/files/artifact-preview-loader";
import { tenantRoomsQueryOptions } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  formatMeetingWorkspaceError,
  isWorkspaceUnsupportedError,
} from "./meeting-workspace-api";
import type {
  MeetingShareFormat,
  MeetingShareResult,
} from "./meeting-workspace-contract";
import { useShareMeetingSummary } from "./meeting-workspace-queries";
import { meetingWorkspaceMessages as m } from "./meeting-workspace.messages";

export interface MeetingPrivacyShareDialogProps {
  captureId: string;
  onClose: () => void;
  summaryMarkdown: string;
  tenantId: string;
  title: string;
}

function serializeShareResult(result: MeetingShareResult): string {
  if (result.format === "json") {
    return result.exported_json
      ? JSON.stringify(result.exported_json, null, 2)
      : result.exported_markdown;
  }
  return result.exported_markdown;
}

export function MeetingPrivacyShareDialog({
  captureId,
  onClose,
  summaryMarkdown,
  tenantId,
  title,
}: MeetingPrivacyShareDialogProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const roomsQuery = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const shareMutation = useShareMeetingSummary(tenantId, captureId);

  const [includeMemo, setIncludeMemo] = useState(false);
  const [format, setFormat] = useState<MeetingShareFormat>("markdown");
  const [targetRoomId, setTargetRoomId] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [memoStrippedNotice, setMemoStrippedNotice] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const includeMemoId = useId();
  const mountedRef = useRef(true);
  const shareInFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    shareInFlightRef.current = false;
    return () => {
      mountedRef.current = false;
      shareInFlightRef.current = false;
    };
  }, [tenantId, captureId]);

  const sendableRooms = (roomsQuery.data?.items ?? []).filter(
    (room) => room.kind !== "thread",
  );

  function formatLocalFallback(nextFormat: MeetingShareFormat): string {
    const cleanSummary = `# ${title}\n\n${summaryMarkdown}`.trim();
    if (nextFormat === "json") {
      return JSON.stringify(
        {
          capture_session_id: captureId,
          title,
          summary_markdown: summaryMarkdown,
          memo_included: false,
          format: "json",
        },
        null,
        2,
      );
    }
    return cleanSummary;
  }

  async function requestSharePayload(roomId?: string): Promise<string | null> {
    if (shareInFlightRef.current) return null;
    shareInFlightRef.current = true;
    setErrorMessage(null);
    setStatusMessage(null);
    setMemoStrippedNotice(false);
    try {
      const result = await shareMutation.mutateAsync({
        format,
        include_memo: includeMemo,
        ...(roomId ? { target_room_id: roomId } : {}),
        title,
      });
      if (!mountedRef.current) return null;
      if (result.memo_excluded_from_summary === true) {
        setMemoStrippedNotice(true);
      }
      return serializeShareResult(result);
    } catch (error) {
      if (!mountedRef.current) return null;
      if (!roomId && isWorkspaceUnsupportedError(error)) {
        if (includeMemo) {
          setErrorMessage(t(m.shareWithMemoUnsupportedError));
          return null;
        }
        return formatLocalFallback(format);
      }
      setErrorMessage(formatMeetingWorkspaceError(error, t));
      return null;
    } finally {
      shareInFlightRef.current = false;
    }
  }

  async function handleCopy() {
    const payload = await requestSharePayload();
    if (payload === null) return;
    try {
      const { writeClipboardText } = await import("@/lib/clipboard");
      await writeClipboardText(payload);
      setStatusMessage(t(m.shareCopiedStatus));
    } catch {
      setErrorMessage(t(m.errorUnknown));
    }
  }

  async function handleDownload() {
    const payload = await requestSharePayload();
    if (payload === null) return;
    const isJson = format === "json";
    triggerArtifactDownload(
      new Blob([payload], {
        type: isJson
          ? "application/json;charset=utf-8"
          : "text/markdown;charset=utf-8",
      }),
      isJson ? "meeting-summary.json" : "meeting-summary.md",
    );
    setStatusMessage(t(m.shareDownloadedStatus));
  }

  async function handleSendToRoom() {
    if (!targetRoomId) return;
    const payload = await requestSharePayload(targetRoomId);
    if (payload === null) return;
    const room = sendableRooms.find((item) => item.id === targetRoomId);
    setStatusMessage(
      t(m.shareSentToRoomStatus, { room: room?.name ?? targetRoomId }),
    );
  }

  return (
    <ModalDialog
      closeOnBackdrop={!shareMutation.isPending}
      description={t(m.shareDialogDescription)}
      footer={
        <Button
          data-voice-close=""
          disabled={shareMutation.isPending}
          onClick={onClose}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(commonMessages.close)}
        </Button>
      }
      onClose={onClose}
      size="md"
      title={t(m.shareDialogTitle)}
      trapFocus
    >
      <div className="space-y-4 px-5 py-4">
        <div
          className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs leading-5 ${
            includeMemo
              ? "border-app-border bg-[var(--app-status-warning-surface)] text-app-ink"
              : "border-app-border bg-[var(--app-status-success-surface)] text-app-ink"
          }`}
          role="status"
        >
          <Icon
            className={`mt-0.5 shrink-0 ${
              includeMemo ? "text-app-warning" : "text-app-success"
            }`}
            icon={includeMemo ? LockIcon : ShieldCheckIcon}
            size={15}
          />
          <span className="font-medium">
            {t(
              includeMemo
                ? m.sharePrivacyBannerIncluded
                : m.sharePrivacyBannerExcluded,
            )}
          </span>
        </div>

        <div className="flex items-start gap-2.5 rounded-xl border border-app-border bg-app-surface px-3.5 py-3">
          <input
            checked={includeMemo}
            className="mt-0.5 size-4 shrink-0 cursor-pointer rounded border-app-border accent-foreground"
            id={includeMemoId}
            onChange={(event) => {
              setIncludeMemo(event.target.checked);
              setStatusMessage(null);
            }}
            type="checkbox"
          />
          <div className="min-w-0 flex-1">
            <label
              className="block cursor-pointer text-sm font-medium text-app-ink"
              htmlFor={includeMemoId}
            >
              {t(m.shareIncludeMemoLabel)}
            </label>
            <p className="mt-0.5 text-xs text-app-muted">
              {t(m.shareIncludeMemoHint)}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs font-medium text-app-muted">
            {t(m.shareFormatLabel)}
          </span>
          <SegmentedTabs
            items={[
              { id: "markdown", label: t(m.shareFormatMarkdown) },
              { id: "json", label: t(m.shareFormatJson) },
            ]}
            label={t(m.shareFormatLabel)}
            onChange={(next) => {
              setFormat(next);
              setStatusMessage(null);
            }}
            value={format}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            disabled={shareMutation.isPending}
            onClick={() => void handleCopy()}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={Copy01Icon} size={14} />
            {t(m.shareCopyAction)}
          </Button>
          <Button
            disabled={shareMutation.isPending}
            onClick={() => void handleDownload()}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={Download04Icon} size={14} />
            {t(m.shareDownloadAction)}
          </Button>
        </div>

        <div className="space-y-2 border-t border-app-border pt-3">
          <p className="text-xs font-medium text-app-muted">
            {t(m.shareRoomSectionLabel)}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-[12rem] flex-1">
              <Select
                aria-label={t(m.shareRoomSectionLabel)}
                disabled={roomsQuery.isPending || sendableRooms.length === 0}
                onValueChange={setTargetRoomId}
                placeholder={
                  roomsQuery.isPending
                    ? t(m.shareRoomLoading)
                    : sendableRooms.length === 0
                      ? t(m.shareRoomEmpty)
                      : t(m.shareRoomPlaceholder)
                }
                value={targetRoomId}
              >
                {sendableRooms.map((room) => (
                  <SelectItem key={room.id} value={room.id}>
                    {room.name}
                  </SelectItem>
                ))}
              </Select>
            </div>
            <Button
              data-voice-risk="never"
              disabled={!targetRoomId || shareMutation.isPending}
              loading={shareMutation.isPending}
              onClick={() => void handleSendToRoom()}
              size="compact"
              tone="primary"
              type="button"
            >
              {t(m.shareSendToRoomAction)}
            </Button>
          </div>
        </div>

        {statusMessage ? (
          <p
            className="inline-flex items-center gap-1.5 text-xs text-app-ink"
            role="status"
          >
            <Icon className="text-app-success" icon={Tick02Icon} size={13} />
            {statusMessage}
          </p>
        ) : null}

        {memoStrippedNotice ? (
          <p
            className="inline-flex items-center gap-1.5 text-xs text-app-muted"
            role="status"
          >
            <Icon
              className="shrink-0 text-app-success"
              icon={ShieldCheckIcon}
              size={13}
            />
            {t(m.shareMemoStrippedNotice)}
          </p>
        ) : null}

        {errorMessage ? (
          <p className="text-xs text-app-danger" role="alert">
            {errorMessage}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}
