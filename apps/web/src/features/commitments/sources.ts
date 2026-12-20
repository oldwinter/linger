import { meetingCopiedLines } from "@/features/memory/meeting-copied-line";
import { requireScope } from "@/features/rooms/bootstrap-queries";
import { loadArtifactPreview } from "@/features/rooms/files/artifact-preview-loader";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMemoryEntry,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { dayKey } from "@/lib/date-format";

import { draft, type Excerpt, type Commitment } from "./ledger";

export interface Source {
  label: string;
  target:
    | { kind: "chat"; roomId: string }
    | { kind: "meeting"; entry: TeamHubMemoryEntry };
}

export function chatSources(
  rooms: TeamHubRoomListItem[],
  tenantId: string,
): Source[] {
  return rooms
    .filter(
      (r) =>
        r.tenant_id === tenantId &&
        !r.archived_at &&
        r.participation !== "left" &&
        !r.direct_peer_archived,
    )
    .map((r) => ({
      label: r.direct_peer?.display_name || r.name,
      target: { kind: "chat", roomId: r.id },
    }));
}

export async function readSource(
  client: TeamHubClient,
  tenantId: string,
  source: Source,
  signal: AbortSignal,
  cursor?: string,
): Promise<{ items: Excerpt[]; next?: string }> {
  const { label, target } = source;
  if (target.kind === "chat") {
    const { roomId } = target;
    const page = await teamHubData(
      client.api.GET("/v0/rooms/{roomId}/messages", {
        params: { path: { roomId }, query: { limit: 50, cursor } },
        signal,
      }),
    );
    signal.throwIfAborted();
    requireScope(
      page.items.every(
        (m) =>
          m.tenant_id === tenantId &&
          m.room_id === roomId &&
          m.author?.tenant_id === tenantId,
      ),
      page,
    );
    return {
      items: page.items
        .filter(
          (m) =>
            m.message_kind === "conversation" &&
            !m.card &&
            m.raw_message.trim(),
        )
        .map((m) => ({
          location: {
            kind: "chat",
            roomId,
            messageId: m.id,
            actorId: m.author.id,
          },
          at: m.created_at,
          speaker: m.author.display_name,
          text: m.raw_message,
          label,
        })),
      next: page.page.has_more ? page.page.next_cursor : undefined,
    };
  }
  const { entry } = target;
  const meeting = entry.meeting;
  if (
    entry.kind !== "meeting" ||
    !meeting?.transcript_document_id ||
    !meeting.transcript_version_id
  )
    throw new Error("Missing meeting transcript");
  const preview = await loadArtifactPreview({
    client,
    documentId: meeting.transcript_document_id,
    versionId: meeting.transcript_version_id,
    signal,
  });
  try {
    signal.throwIfAborted();
    if (!preview.textContent) throw new Error("Unavailable transcript");
    return {
      items: meetingCopiedLines(preview.textContent).map((line, turn) => ({
        location: {
          kind: "meeting",
          entryId: entry.id,
          versionId: meeting.transcript_version_id,
          seconds: line.startSeconds,
          turn,
        },
        label,
        speaker: line.speaker ?? "",
        text: line.text,
        at: new Date(
          Date.parse(meeting.started_at) + line.startSeconds * 1000,
        ).toISOString(),
      })),
    };
  } finally {
    preview.dispose();
  }
}

// Sequential, bounded local inference. Keep partial results out of the ledger on cancel or failure.
export async function preview(
  client: TeamHubClient,
  tenantId: string,
  actorId: string,
  selected: Excerpt[],
  signal: AbortSignal,
) {
  const drafts: Commitment[] = [];
  const remaining = [...selected];
  while (remaining.length) {
    signal.throwIfAborted();
    const batch: Excerpt[] = [];
    let total = 0;
    while (remaining[0] && batch.length < 8) {
      const n = Array.from(remaining[0].text).length;
      if (n > 3000) throw new Error("Excerpt too long");
      if (total + n > 8000) break;
      total += n;
      batch.push(remaining.shift()!);
    }
    const result = await teamHubData(
      client.api.POST("/v0/tenants/{tenantId}/me/commitment-preview", {
        body: {
          excerpts: batch.map((e) => ({
            day: dayKey(new Date(e.at)),
            speaker: Array.from(e.speaker).slice(0, 160).join(""),
            text: e.text,
          })),
        },
        params: { path: { tenantId } },
        signal,
      }),
    );
    signal.throwIfAborted();
    for (const suggestion of result.suggestions) {
      const source = batch[suggestion.index];
      if (!source) throw new Error("Unknown excerpt");
      drafts.push(draft(source, actorId, suggestion));
    }
  }
  return drafts;
}
