import {
  ArrowDown01Icon,
  LaptopIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useState } from "react";
import { ActionMenu } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { normalizeComputerTargets } from "@/features/teamhub/teamhub-agent-client";
import { useTranslation } from "@/i18n/use-translation";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import {
  readRoomComposerDraft,
  writeRoomComposerDraft,
  type RoomComposerDraft,
  type RoomDraftScope,
} from "../../room-drafts";
import { useRoomComposerDraft } from "../../use-room-draft-store";
import { ChatComposerNotice } from "../chat-notice-bar";
import { computerCopy } from "./computer-copy";

type Computer = Pick<
  TeamHubLocalComputerPage["items"][number],
  "computer_id" | "display_name" | "status" | "upgrade_required"
>;

export function hasComputerBindings(
  draft: RoomComposerDraft,
  hasFiles: boolean,
) {
  // Literal path syntax only. Never resolve local paths or probe the filesystem.
  return Boolean(
    hasFiles ||
    draft.documentContexts.length ||
    draft.documentReferences.length ||
    draft.skillReferences.length ||
    draft.voiceMaterials?.length ||
    draft.contextMessages?.length ||
    draft.blockQuote ||
    draft.inlineQuotes?.length ||
    /(?:^|[\s`"'(])(?:file:\/\/|[a-z]:[\\/]|\\\\|~\/|\/[^/\s]+\/)/iu.test(
      draft.body,
    ),
  );
}

function selectTargetComputerId(draft: RoomComposerDraft) {
  return draft.targetComputerId;
}

export function useDraftComputer(scope: RoomDraftScope) {
  return useRoomComposerDraft(scope, selectTargetComputerId);
}

export function useComputerTarget({
  scope,
  id: targetId,
  computers: inventory,
  unavailable,
  hasFiles,
  directComputerId,
  onChange,
}: {
  scope: RoomDraftScope;
  id?: string;
  computers?: readonly Computer[];
  unavailable: boolean;
  hasFiles: boolean;
  directComputerId?: string;
  onChange: () => void;
}) {
  const { language } = useTranslation();
  const copy = computerCopy(language);
  const id =
    typeof targetId === "string" && targetId.trim() ? targetId : undefined;
  const computers = useMemo(
    () => (inventory == null ? undefined : normalizeComputerTargets(inventory)),
    [inventory],
  );
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState(false);
  const scopeKey = useMemo(
    () =>
      [
        scope.accountId,
        scope.tenantId,
        scope.roomId,
        scope.threadId ?? "",
        scope.memoryOnly ? "1" : "0",
      ].join(":"),
    [
      scope.accountId,
      scope.memoryOnly,
      scope.roomId,
      scope.tenantId,
      scope.threadId,
    ],
  );
  useEffect(() => {
    setOpen(false);
    setReview(false);
  }, [scopeKey]);
  const hasBindings = useRoomComposerDraft(scope, (draft) =>
    hasComputerBindings(draft, hasFiles),
  );
  const selected = computers?.find((item) => item.computer_id === id);
  const problem = !id
    ? undefined
    : unavailable || !computers
      ? copy.checking
      : !selected
        ? copy.missing
        : selected.status !== "online" || selected.upgrade_required
          ? copy.disconnected
          : directComputerId && directComputerId !== id
            ? copy.mismatch
            : undefined;
  const showReview = Boolean(id) && review && hasBindings;
  function choose(next?: string) {
    const draft = readRoomComposerDraft(scope);
    if (next === draft.targetComputerId) return;
    if (draft.targetComputerId && hasComputerBindings(draft, hasFiles)) {
      setReview(true);
      return;
    }
    setReview(false);
    onChange();
    writeRoomComposerDraft(scope, { ...draft, targetComputerId: next });
  }
  const text = showReview ? copy.bound : problem;
  const check = <Icon icon={Tick02Icon} size={15} />;
  return {
    blocked: Boolean(problem),
    choose,
    commandError: copy.command,
    computers: computers ?? [],
    copy,
    id,
    selected,
    shortId: id ? shortId(id, computers) : "",
    noticeKey: text
      ? `${id ?? ""}:${showReview ? "bound" : "problem"}:${text}`
      : "",
    notice: text ? (
      <ChatComposerNotice
        tone="warning"
        role="alert"
        action={
          !showReview ? (
            <Button
              size="compact"
              tone="secondary"
              onClick={() => setOpen(true)}
            >
              {copy.change}
            </Button>
          ) : undefined
        }
      >
        <span data-computer-notice="">{text}</span>
      </ChatComposerNotice>
    ) : null,
    picker:
      id || computers?.length ? (
        <ActionMenu
          label={copy.choose}
          buttonTitle={
            id
              ? [selected?.display_name, id].filter(Boolean).join(" · ")
              : copy.choose
          }
          triggerTestId="target-computer"
          placement="top-start"
          open={open}
          onOpenChange={setOpen}
          buttonClassName="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-full bg-app-surface-soft px-2 text-xs text-app-ink hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
          trigger={
            <>
              <Icon icon={LaptopIcon} size={14} />
              <span className="max-w-36 truncate" data-computer-picker="">
                {selected?.display_name ?? copy.computer}
              </span>
              {id ? (
                <span className="text-app-muted" title={id}>
                  {shortId(id, computers)}
                </span>
              ) : null}
              <Icon icon={ArrowDown01Icon} size={12} />
            </>
          }
          items={[
            {
              label: copy.automatic,
              checked: !id,
              trailing: !id ? check : undefined,
              onSelect: () => choose(),
            },
            ...(computers ?? []).map((item) => {
              const chosen = item.computer_id === id;
              const online = item.status === "online" && !item.upgrade_required;
              const label = shortId(item.computer_id, computers);
              return {
                id: item.computer_id,
                label: item.display_name,
                title: item.computer_id,
                ariaLabel: [item.display_name, label].join(" · "),
                dataAttributes: { "data-computer-option": item.computer_id },
                checked: chosen,
                icon: <Icon icon={LaptopIcon} size={15} />,
                trailing: chosen ? check : undefined,
                description: [label, online ? copy.online : copy.offline].join(
                  " · ",
                ),
                descriptionTone: online ? ("success" as const) : undefined,
                onSelect: () => choose(item.computer_id),
              };
            }),
          ]}
        />
      ) : null,
  };
}

export function shortId(id: unknown, computers: readonly Computer[] = []) {
  if (typeof id !== "string" || !id.trim()) return "";
  let size = 8;
  while (
    size < id.length &&
    Array.isArray(computers) &&
    computers.some(
      (item) =>
        typeof item?.computer_id === "string" &&
        item.computer_id !== id &&
        item.computer_id.endsWith(id.slice(-size)),
    )
  )
    size++;
  return id.slice(-size);
}
