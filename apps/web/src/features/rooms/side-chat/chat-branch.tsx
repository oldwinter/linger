import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { createPath, useLocation, useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  createTeamHubIdempotencyKey,
  TeamHubError,
} from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubChatBranchComparison } from "@/features/teamhub/teamhub-types";
import {
  computeInlineDiff,
  type InlineDiffSpan,
} from "@/features/wiki/wiki-diff";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { messageLink } from "../message-link";
import { readRoomComposerDraft, writeRoomComposerDraft } from "../room-drafts";
import { teamHubQueryRoot } from "../room-queries";
import { roomChatPath } from "../room-routes";
import { createSourceJumpState } from "../source-jump";
import { sideChatMessages as messages } from "./side-chat.messages";
import {
  createRoomSideChat,
  invalidateRoomSideChats,
} from "./side-chat-queries";

type Turn = TeamHubChatBranchComparison["context"][number];

function unavailable(error: unknown) {
  return error instanceof TeamHubError && [403, 404].includes(error.status);
}

function comparisonLists(value: TeamHubChatBranchComparison) {
  const list = <T,>(items: T[] | null | undefined) =>
    (Array.isArray(items) ? items : []).filter(Boolean);
  return {
    ...value,
    context: list(value.context),
    main: list(value.main),
    branch: list(value.branch),
  };
}

export function CreateBranchDialog({
  tenantId,
  roomId,
  messageId,
  onClose,
}: {
  tenantId: string;
  roomId: string;
  messageId: string;
  onClose: () => void;
}) {
  const t = useT();
  const navigate = useNavigate();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [name, setName] = useState(() => t(messages.branchDefault));
  const attempt = useRef<{ title: string; key: string } | null>(null);
  const creating = useRef(false);
  const create = useMutation({
    mutationFn: ({ title, key }: { title: string; key: string }) =>
      createRoomSideChat(client, roomId, {
        title,
        forked_from_message_id: messageId,
        branch_request_id: key,
      }),
    onSuccess: () => invalidateRoomSideChats(queryClient, tenantId, roomId),
    onSettled: () => {
      creating.current = false;
    },
  });
  return (
    <ModalDialog
      title={t(messages.branchTitle)}
      description={t(messages.branchExplain)}
      size="sm"
      onClose={onClose}
    >
      <form
        className="space-y-4 px-5 pb-5"
        onSubmit={(event) => {
          event.preventDefault();
          const title = name.trim();
          if (!title || creating.current) return;
          creating.current = true;
          if (attempt.current?.title !== title) {
            attempt.current = { title, key: createTeamHubIdempotencyKey() };
          }
          create.mutate(attempt.current, {
            onSuccess: (branch) => {
              onClose();
              void navigate(roomChatPath(tenantId, branch.id), {
                state: { focusComposer: true },
              });
            },
          });
        }}
      >
        <label className="block text-sm font-medium">
          {t(messages.branchName)}
          <input
            className="mt-2 block w-full rounded-lg border border-border bg-background px-3 py-2 text-foreground focus:ring-2 focus:ring-ring"
            data-autofocus
            disabled={create.isPending}
            maxLength={120}
            value={name}
            onChange={(event) => setName(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
          />
        </label>
        {create.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {t(
              unavailable(create.error)
                ? messages.branchMissing
                : messages.createFailed,
            )}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button tone="ghost" onClick={onClose}>
            {t(messages.cancelAction)}
          </Button>
          <Button
            type="submit"
            tone="primary"
            disabled={!name.trim() || create.isPending}
            loading={create.isPending}
          >
            {t(messages.branchCreate)}
          </Button>
        </div>
      </form>
    </ModalDialog>
  );
}

interface ComparisonProps {
  accountId: string;
  tenantId: string;
  parentId: string;
  branchId: string;
  messageId: string;
  onClose: () => void;
}

export function CompareBranchDialog({
  accountId,
  tenantId,
  parentId,
  branchId,
  messageId,
  onClose,
}: ComparisonProps) {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const { client } = useTeamHubRuntime();
  const path = roomChatPath(tenantId, parentId);
  const [choice, setChoice] = useState<Turn>();
  const [problem, setProblem] = useState<
    "branchChanged" | "branchDraftError"
  >();
  const excerpt = useRef<HTMLTextAreaElement>(null);
  const appending = useRef(false);
  const query = useQuery({
    queryKey: [
      ...teamHubQueryRoot,
      tenantId,
      "branch-comparison",
      accountId,
      parentId,
      branchId,
      messageId,
    ],
    queryFn: async ({ signal }) => {
      const result = await teamHubData(
        client.api.GET(
          "/v0/rooms/{roomId}/side-chats/{sideChatId}/comparison",
          {
            params: { path: { roomId: parentId, sideChatId: branchId } },
            signal,
          },
        ),
      );
      const comparison = comparisonLists(result);
      if (
        comparison.account_id !== accountId ||
        comparison.tenant_id !== tenantId ||
        comparison.context.at(-1)?.id !== messageId
      ) {
        throw new Error("Mismatched branch");
      }
      return comparison;
    },
    retry: false,
    gcTime: 0,
  });
  const data = query.isSuccess ? query.data : undefined;
  const selected = data?.branch.find(
    (item) => item.id === choice?.id && item.text === choice.text,
  );

  useLayoutEffect(() => {
    if (selected) excerpt.current?.focus();
  }, [selected]);

  function back() {
    setChoice(undefined);
    setProblem(undefined);
  }

  async function appendDraft() {
    const editor = excerpt.current;
    if (!editor || !selected || query.isFetching || appending.current) return;
    const { selectionStart: start, selectionEnd: end } = editor;
    const value = selected.text.replace(/\r\n?/gu, "\n");
    const passage = (start === end ? value : value.slice(start, end)).trim();
    if (!passage) return;
    // A fresh, authorized read must still contain the exact selected message.
    appending.current = true;
    const fresh = await query.refetch();
    appending.current = false;
    if (!editor.isConnected || !fresh.isSuccess) return;
    if (
      !fresh.data.branch.some(
        (item) => item.id === selected.id && item.text === selected.text,
      )
    ) {
      setChoice(undefined);
      setProblem("branchChanged");
      return;
    }
    const scope = { accountId, tenantId, roomId: parentId };
    const draft = readRoomComposerDraft(scope);
    const source = messageLink(roomChatPath(tenantId, branchId), selected.id);
    const name =
      fresh.data.title.replace(/[\r\n[\]\\]/gu, " ") ||
      t(messages.branchDefault);
    const label = t(messages.branchSource, { name });
    const quote = passage
      .split(/\r?\n/u)
      .map((line) => `> ${line}`)
      .join("\n");
    const addition = `[${label}](${source})\n${quote}`;
    const body = draft.body ? `${draft.body}\n\n${addition}` : addition;
    if (body.length <= 50_000) {
      writeRoomComposerDraft(scope, { ...draft, body });
      if (readRoomComposerDraft(scope).body === body) {
        onClose();
        void navigate(path, { state: { focusComposer: true } });
        return;
      }
    }
    setProblem("branchDraftError");
  }

  return (
    <ModalDialog
      size="xl"
      title={t(messages.compareTitle)}
      description={t(
        selected ? messages.branchDraftHint : messages.compareHint,
      )}
      onClose={onClose}
      onCancel={selected ? back : onClose}
      footer={
        selected ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button tone="ghost" onClick={back}>
              {t(messages.branchBack)}
            </Button>
            <Button
              tone="primary"
              disabled={query.isFetching}
              onClick={() => void appendDraft()}
            >
              {t(messages.branchAppend)}
            </Button>
          </div>
        ) : null
      }
    >
      <div className="px-5 pb-4">
        {problem && data ? (
          <p className="text-sm text-destructive" role="alert">
            {t(messages[problem])}
          </p>
        ) : null}
        {query.isError ? (
          <div className="space-y-3">
            <p role="alert">
              {t(
                unavailable(query.error)
                  ? messages.branchMissing
                  : messages.branchLoadError,
              )}
            </p>
            <Button
              onClick={() => {
                back();
                void query.refetch();
              }}
            >
              {t(messages.branchRetry)}
            </Button>
          </div>
        ) : !data ? (
          <p role="status">{t(messages.branchLoading)}</p>
        ) : selected ? (
          <label className="block text-sm">
            {t(messages.branchExcerpt)}
            <textarea
              className="mt-2 block max-h-[45vh] w-full rounded-lg border border-border bg-background p-3 text-sm leading-relaxed focus:ring-2 focus:ring-ring"
              readOnly
              ref={excerpt}
              rows={10}
              value={selected.text}
            />
          </label>
        ) : (
          <div className="space-y-3 text-sm">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <details className="min-w-0 flex-1">
                <summary className="cursor-pointer py-1 font-medium">
                  {t(messages.branchShared, { count: data.context.length })}
                </summary>
                {data.context.map((turn) => (
                  <BranchTurn key={turn.id} turn={turn} />
                ))}
              </details>
              <Button
                size="compact"
                tone="ghost"
                onClick={() => {
                  onClose();
                  const targetPath = messageLink(path, messageId);
                  void navigate(targetPath, {
                    replace: createPath(location) === targetPath,
                    state: createSourceJumpState(),
                  });
                }}
              >
                {t(messages.branchOrigin)}
              </Button>
            </div>
            <div className="grid grid-cols-2 gap-x-3">
              <h3 className="border-b border-border py-2 font-semibold">
                {t(messages.mainChatTab)}
              </h3>
              <h3 className="break-words border-b border-border py-2 font-semibold">
                {data.title || t(messages.branchDefault)}
              </h3>
              {Array.from(
                { length: Math.max(1, data.main.length, data.branch.length) },
                (_, index) => {
                  const main = data.main[index];
                  const branch = data.branch[index];
                  const diff =
                    main &&
                    branch &&
                    main.author_kind === branch.author_kind &&
                    main.text !== branch.text
                      ? computeInlineDiff(main.text, branch.text)
                      : undefined;
                  return (
                    <div
                      key={main?.id ?? branch?.id ?? "empty"}
                      className="col-span-2 grid grid-cols-2 gap-3 border-b border-border/60"
                    >
                      <BranchTurn
                        turn={main}
                        spans={diff?.beforeSpans}
                        empty={!data.main.length && !index}
                      />
                      <BranchTurn
                        turn={branch}
                        spans={diff?.afterSpans}
                        empty={!data.branch.length && !index}
                        choose={() => {
                          setProblem(undefined);
                          setChoice(branch);
                        }}
                      />
                    </div>
                  );
                },
              )}
            </div>
          </div>
        )}
      </div>
    </ModalDialog>
  );
}

function BranchTurn({
  turn,
  spans,
  choose,
  empty,
}: {
  turn?: Turn;
  spans?: InlineDiffSpan[];
  choose?: () => void;
  empty?: boolean;
}) {
  const t = useT();
  if (!turn)
    return (
      <p className="py-4 text-muted-foreground">
        {empty ? t(messages.branchEmpty) : null}
      </p>
    );
  return (
    <article className="min-w-0 space-y-2 py-3">
      <header className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        <span>
          {t(
            turn.author_kind === "human"
              ? messages.branchYou
              : messages.branchAgent,
          )}
        </span>
        <time dateTime={turn.created_at}>
          {new Date(turn.created_at).toLocaleString(formatLocale(), {
            dateStyle: "short",
            timeStyle: "short",
          })}
        </time>
      </header>
      <p className="whitespace-pre-wrap break-words leading-relaxed [overflow-wrap:anywhere]">
        {spans?.map((span, index) =>
          span.kind === "equal" ? (
            span.text
          ) : (
            <mark
              key={index}
              className={
                span.kind === "added"
                  ? "rounded-sm bg-app-success/20 font-medium text-foreground"
                  : "rounded-sm bg-app-warning/20 font-medium text-foreground"
              }
            >
              {span.text}
            </mark>
          ),
        ) ??
          (turn.text || t(messages.branchOmitted))}
      </p>
      {choose && turn.text ? (
        <Button
          className="max-w-full"
          size="compact"
          tone="subtle"
          onClick={choose}
        >
          {t(messages.branchChoose)}
        </Button>
      ) : null}
    </article>
  );
}
