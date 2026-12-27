import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Select, SelectItem } from "@/components/ui/select";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import {
  trustExchangesQueryOptions,
  trustPeersQueryOptions,
  useTrustNetworkMutations,
  type TrustExchangeRecord,
} from "@/features/trust-network/trust-network-queries";
import { useT } from "@/i18n/use-translation";
import { CardBox } from "../cards/card-shell";
import { ApprovalFooter } from "../cards/approval-card";
import { privacyMessages as m } from "./privacy-hold.messages";

const words = {
  approve: m.approve,
  approveRisk: "never",
  approved: m.approved,
  deny: m.deny,
  denied: m.rejected,
  running: m.sending,
} as const;

export function ShareReview({
  exchange,
  name,
  onDecide,
  onChanged,
  text,
}: {
  exchange: TrustExchangeRecord;
  name: string;
  onDecide: (approve: boolean, id: string, digest: string) => Promise<unknown>;
  onChanged: () => void;
  text?: string;
}) {
  const t = useT();
  const locked = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<"approved" | "rejected">();
  const preview = exchange.payload_preview;
  const summary =
    exchange.protocol === "file_transfer"
      ? t(m.file, {
          name: exchange.file_name ?? "",
          size: exchange.file_size_bytes ?? 0,
        })
      : exchange.protocol === "task_sync"
        ? t(m.task)
        : t(m.schedule);
  const lines = [
    preview?.title,
    preview?.checkpoint_note,
    preview?.timezone,
    preview?.note,
    text,
  ].filter((line): line is string => typeof line === "string" && Boolean(line));
  if (Array.isArray(preview?.free_slots)) {
    for (const slot of preview.free_slots) {
      if (typeof slot?.start_at === "string" && typeof slot.end_at === "string")
        lines.push([slot.start_at, slot.end_at].join(" – "));
    }
  }
  const submit = async ({ decision }: { decision: string }) => {
    if (locked.current || result) return false;
    locked.current = true;
    setSubmitting(true);
    setError(undefined);
    try {
      await onDecide(
        decision === "approve",
        exchange.id,
        exchange.payload_sha256,
      );
      setResult(decision === "approve" ? "approved" : "rejected");
      return true;
    } catch (cause) {
      if (
        cause instanceof TeamHubError &&
        cause.code === "PAYLOAD_HASH_MISMATCH"
      ) {
        setError(t(m.mismatch));
        onChanged();
      } else setError(t(m.blocked));
      return false;
    } finally {
      locked.current = false;
      setSubmitting(false);
    }
  };
  return (
    <CardBox className="mb-2 min-w-0" label={t(m.review)} heading={t(m.review)}>
      <p className="text-sm text-app-ink [overflow-wrap:anywhere]">
        {t(m.outside, { name })}
      </p>
      <div className="my-3 max-h-36 overflow-y-auto whitespace-pre-wrap rounded-lg bg-app-surface-soft p-3 text-sm [overflow-wrap:anywhere]">
        <p className="font-medium">{summary}</p>
        {lines.length ? (
          <p className="mt-1 text-app-muted">{lines.join("\n")}</p>
        ) : null}
      </div>
      {result ? (
        <p role="status">{t(m[result])}</p>
      ) : (
        <ApprovalFooter
          reasonMode="none"
          words={words}
          decision={{
            canDecide: true,
            submitting,
            submit,
            error,
            card: undefined,
          }}
        />
      )}
    </CardBox>
  );
}

export const ROOM_CONTACT_SHARE_EVENT = "linger:room-contact-share";

// Contact trust authorizes a connection, never a new disclosure. Only the
// exchange owner sees this local card. No proposal is posted to Room history.
export default function RoomSharing({
  client,
  accountId,
  tenantId,
  roomId,
  text,
}: {
  client: TeamHubClient;
  accountId: string;
  tenantId: string;
  roomId: string;
  text: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [peerId, setPeerId] = useState("");
  const [error, setError] = useState<string>();
  const [changed, setChanged] = useState<string>();
  const [staged, setStaged] = useState<{
    exchange: TrustExchangeRecord;
    text: string;
  }>();
  const lock = useRef(false);

  useEffect(() => {
    const handleOpen = (event: Event) => {
      const targetRoomId = (event as CustomEvent<{ roomId?: string }>).detail
        ?.roomId;
      if (targetRoomId === roomId) {
        setOpen(true);
      }
    };
    window.addEventListener(ROOM_CONTACT_SHARE_EVENT, handleOpen);
    return () =>
      window.removeEventListener(ROOM_CONTACT_SHARE_EVENT, handleOpen);
  }, [roomId]);
  const exchanges = useQuery({
    ...trustExchangesQueryOptions(client, tenantId, accountId),
    refetchInterval: 30_000,
    retry: false,
  });
  const pending =
    exchanges.data?.items.filter(
      (ex) =>
        ex.direction === "outbound" &&
        ex.status === "pending_owner_approval" &&
        ex.origin_room_id === roomId,
    ) ?? [];
  const peers = useQuery({
    ...trustPeersQueryOptions(client, tenantId, accountId),
    enabled: open || pending.length > 0 || Boolean(staged),
    staleTime: 30_000,
    retry: false,
  });
  const contacts =
    peers.data?.items.filter((peer) => peer.status === "active") ?? [];
  const { proposeFile, approveExchange, rejectExchange } =
    useTrustNetworkMutations(client, tenantId);
  const review = pending[0] ?? staged?.exchange;
  const peer = contacts.find((p) => p.id === review?.peer_id);
  async function stage() {
    if (lock.current || !contacts.some((p) => p.id === peerId) || !text.trim())
      return;
    lock.current = true;
    setError(undefined);
    try {
      let encoded = "";
      for (const byte of new TextEncoder().encode(text))
        encoded += String.fromCharCode(byte);
      const exchange = await proposeFile.mutateAsync({
        origin_room_id: roomId,
        peer_id: peerId,
        file_name: "message.txt",
        media_type: "text/plain",
        content_base64: btoa(encoded),
      });
      if (
        exchange.origin_room_id !== roomId ||
        exchange.peer_id !== peerId ||
        exchange.status !== "pending_owner_approval" ||
        !exchange.payload_sha256
      )
        throw new Error();
      setStaged({ exchange, text });
      setOpen(false);
    } catch {
      setError(t(m.blocked));
    } finally {
      lock.current = false;
    }
  }
  if (review && peer && review.payload_sha256) {
    return (
      <div className="room-readable">
        {changed === review.id ? (
          <p role="alert" className="mb-1 text-sm text-app-warning">
            {t(m.mismatch)}
          </p>
        ) : null}
        <ShareReview
          key={review.id + review.payload_sha256}
          exchange={review}
          name={peer.display_name}
          text={
            review.id === staged?.exchange.id &&
            review.payload_sha256 === staged.exchange.payload_sha256
              ? staged.text
              : undefined
          }
          onChanged={() => {
            setChanged(review.id);
            setStaged(undefined);
            void exchanges.refetch();
          }}
          onDecide={async (approve, exchangeId, digest) => {
            if (approve)
              await approveExchange.mutateAsync({
                exchangeId,
                body: { expected_payload_sha256: digest },
              });
            else await rejectExchange.mutateAsync(exchangeId);
            setChanged(undefined);
            setStaged(undefined);
          }}
        />
      </div>
    );
  }
  if (!open || !text.trim()) return null;
  return (
    <div className="room-readable mb-1 flex flex-wrap items-center gap-2">
      <Button type="button" size="compact" onClick={() => setOpen(false)}>
        {t(m.cancel)}
      </Button>
      {contacts.length ? (
        <>
          <Select
            aria-label={t(m.choose)}
            value={peerId}
            onValueChange={setPeerId}
            placeholder={t(m.choose)}
          >
            {contacts.map((contact) => (
              <SelectItem value={contact.id} key={contact.id}>
                {contact.display_name}
              </SelectItem>
            ))}
          </Select>
          <Button
            type="button"
            size="compact"
            data-voice-risk="never"
            disabled={!peerId || proposeFile.isPending}
            onClick={() => void stage()}
          >
            {t(m.preview)}
          </Button>
        </>
      ) : peers.isPending ? null : (
        <span className="text-xs text-app-muted">
          {peers.isError ? t(m.blocked) : t(m.noContacts)}
        </span>
      )}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
