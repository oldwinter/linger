import {
  BubbleChatIcon,
  SentIcon,
  TaskAdd01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { fieldControlClassName } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { roomMessageSender } from "@/features/rooms/chat/room-message-sender";
import { documentDownloadContent } from "@/features/rooms/documents/document-download-content";
import {
  readRoomComposerDraft,
  writeRoomComposerDraft,
} from "@/features/rooms/room-drafts";
import {
  anotherMeQueryOptions,
  teamHubIdentityQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  appendWikiPromptToDraft,
  buildAskAboutWikiPagePrompt,
  buildDispatchToAgentPayload,
  selectDispatchableAgents,
  wikiLivingActionIdempotencyKey,
} from "./wiki-living-actions-model";
import { wikiLivingMessages as m } from "./wiki-living.messages";
import { wikiPageExcerpt } from "./wiki-page-share";
import { wikiDocumentPath } from "./wiki-routes";

function useWikiPageMarkdown(
  tenantId: string,
  documentId: string,
  updatedAt: string,
) {
  const { client } = useTeamHubRuntime();
  return useQuery({
    queryFn: async () =>
      (await documentDownloadContent(client, documentId)).blob.text(),
    queryKey: [
      "teamhub",
      tenantId,
      "wiki-living-markdown",
      documentId,
      updatedAt,
    ],
    staleTime: 60_000,
    retry: false,
  });
}

function WikiContextSummaryCard({
  title,
  markdown,
  isPending,
  isError,
}: {
  title: string;
  markdown?: string;
  isPending: boolean;
  isError: boolean;
}) {
  const t = useT();
  const excerpt = markdown ? wikiPageExcerpt(markdown) : "";
  return (
    <div className="rounded-lg border border-border bg-[var(--app-status-neutral-surface)]/60 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-foreground">{title}</span>
      </div>
      {isPending ? (
        <p className="mt-2 flex items-center gap-1.5 text-app-muted">
          <Spinner size={12} />
          <span>{t(m.loadingPageContext)}</span>
        </p>
      ) : isError ? (
        <p className="mt-2 text-app-muted">{t(m.pageContextUnavailable)}</p>
      ) : excerpt ? (
        <p className="mt-2 line-clamp-3 leading-relaxed text-app-muted">
          {excerpt}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Lightweight dialog that carries the Wiki page's title, document_id, and
 * summary excerpt into Another Me's conversation — either sending a follow-up
 * question directly or drafting it in the composer.
 */
export function WikiAskDialog({
  documentId,
  pageKey,
  tenantId,
  title,
  updatedAt,
  onClose,
}: {
  documentId: string;
  pageKey?: string;
  tenantId: string;
  title: string;
  updatedAt: string;
  onClose: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const navigate = useNavigate();
  const [question, setQuestion] = useState("");
  const [nonce] = useState(() => `${Date.now()}`);
  const sendInFlightRef = useRef(false);

  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const anotherMe = useQuery(anotherMeQueryOptions(client, tenantId));
  const markdownQuery = useWikiPageMarkdown(tenantId, documentId, updatedAt);

  const accountId = identity.data?.account.id;
  const anotherMeRoomId = anotherMe.data?.room_id;
  const pageUrl = new URL(
    wikiDocumentPath(tenantId, documentId),
    window.location.origin,
  ).toString();

  const sendMutation = useMutation({
    mutationFn: async () => {
      if (!anotherMeRoomId) {
        throw new Error(t(m.askAnotherMeUnavailable));
      }
      const prompt = buildAskAboutWikiPagePrompt(
        {
          documentId,
          markdown: markdownQuery.data,
          pageKey,
          title,
          url: pageUrl,
        },
        question,
      );
      await roomMessageSender(client).createMessage({
        attachments: [],
        body: prompt,
        idempotencyKey: wikiLivingActionIdempotencyKey(
          "ask",
          documentId,
          anotherMeRoomId,
          nonce,
        ),
        mentions: [],
        roomId: anotherMeRoomId,
      });
      return anotherMeRoomId;
    },
    onSuccess: (roomId) => {
      onClose();
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`,
      );
    },
    onSettled: () => {
      sendInFlightRef.current = false;
    },
  });

  function openDraftInAnotherMe() {
    if (!anotherMeRoomId || sendInFlightRef.current || sendMutation.isPending) {
      return;
    }
    const prompt = buildAskAboutWikiPagePrompt(
      {
        documentId,
        markdown: markdownQuery.data,
        pageKey,
        title,
        url: pageUrl,
      },
      question,
    );
    if (accountId) {
      const scope = { accountId, roomId: anotherMeRoomId, tenantId };
      const current = readRoomComposerDraft(scope);
      writeRoomComposerDraft(scope, {
        ...current,
        body: appendWikiPromptToDraft(current.body, prompt),
      });
    }
    onClose();
    void navigate(
      `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(anotherMeRoomId)}/chat`,
      { state: { focusComposer: true } },
    );
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!anotherMeRoomId || sendInFlightRef.current || sendMutation.isPending) {
      return;
    }
    if (question.trim()) {
      sendInFlightRef.current = true;
      sendMutation.mutate();
    } else {
      openDraftInAnotherMe();
    }
  }

  const hasQuestion = question.trim().length > 0;
  const anotherMeReady = Boolean(anotherMeRoomId);

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(m.askDialogDescription)}
      footer={
        <>
          <Button onClick={onClose} size="compact" tone="secondary">
            {t(commonMessages.cancel)}
          </Button>
          {hasQuestion ? (
            <Button
              disabled={!anotherMeReady || sendMutation.isPending}
              onClick={openDraftInAnotherMe}
              size="compact"
              tone="secondary"
            >
              {t(m.askDraftInChat)}
            </Button>
          ) : null}
          <Button
            data-voice-risk="never"
            disabled={!anotherMeReady}
            form="wiki-ask-form"
            loading={sendMutation.isPending}
            size="compact"
            tone="primary"
            type="submit"
          >
            <Icon icon={SentIcon} size={14} />
            {hasQuestion ? t(m.askSendAndOpen) : t(m.askOpenInChat)}
          </Button>
        </>
      }
      onClose={onClose}
      size="md"
      title={t(m.askDialogTitle)}
    >
      <form
        className="flex flex-col gap-3 px-5 pt-1 pb-2"
        id="wiki-ask-form"
        onSubmit={handleSubmit}
      >
        <WikiContextSummaryCard
          isError={markdownQuery.isError}
          isPending={markdownQuery.isPending}
          markdown={markdownQuery.data}
          title={title}
        />

        {!anotherMe.isPending && !anotherMeReady ? (
          <p
            className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs text-[var(--app-status-warning-text)]"
            role="status"
          >
            {t(m.askAnotherMeUnavailable)}
          </p>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <label
            className="text-sm font-medium text-foreground"
            htmlFor="wiki-ask-question"
          >
            {t(m.askQuestionLabel)}
          </label>
          <textarea
            className={`${fieldControlClassName} min-h-24 resize-y py-2`}
            id="wiki-ask-question"
            onChange={(event) => setQuestion(event.target.value)}
            placeholder={t(m.askQuestionPlaceholder)}
            rows={3}
            value={question}
          />
        </div>

        {sendMutation.isError ? (
          <p className="text-xs text-app-danger" role="alert">
            {sendMutation.error.message || t(m.askFailed)}
          </p>
        ) : null}
      </form>
    </ModalDialog>
  );
}

type DispatchDeliveryMode = "direct_chat" | "issue";

/**
 * Dispatches a Wiki page with a one-line instruction to one of the Sponsor's
 * specialist General Agents via Direct chat or an assigned Work Item + chat.
 */
export function WikiDispatchDialog({
  documentId,
  pageKey,
  tenantId,
  title,
  updatedAt,
  onClose,
}: {
  documentId: string;
  pageKey?: string;
  tenantId: string;
  title: string;
  updatedAt: string;
  onClose: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [selectedActorId, setSelectedActorId] = useState("");
  const [instruction, setInstruction] = useState("");
  const [deliveryMode, setDeliveryMode] =
    useState<DispatchDeliveryMode>("direct_chat");
  const [nonce] = useState(() => `${Date.now()}`);
  const dispatchInFlightRef = useRef(false);

  const agentsQuery = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const markdownQuery = useWikiPageMarkdown(tenantId, documentId, updatedAt);

  const specialistAgents = selectDispatchableAgents(
    agentsQuery.data?.items ?? [],
  );
  const effectiveActorId =
    selectedActorId &&
    specialistAgents.some((agent) => agent.actor.id === selectedActorId)
      ? selectedActorId
      : (specialistAgents[0]?.actor.id ?? "");
  const selectedAgent = specialistAgents.find(
    (agent) => agent.actor.id === effectiveActorId,
  );

  const pageUrl = new URL(
    wikiDocumentPath(tenantId, documentId),
    window.location.origin,
  ).toString();

  const dispatchMutation = useMutation({
    mutationFn: async () => {
      if (!selectedAgent) {
        throw new Error(t(m.dispatchNoAgents));
      }
      const directRoom = await teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/direct-rooms", {
          params: { path: { tenantId } },
          body: { peer_actor_id: selectedAgent.actor.id },
        }),
      );
      const payload = buildDispatchToAgentPayload(
        {
          documentId,
          markdown: markdownQuery.data,
          pageKey,
          title,
          url: pageUrl,
        },
        instruction,
      );

      let body = payload.chatMessage;
      if (deliveryMode === "issue") {
        const created = await teamHubData(
          client.api.POST("/v0/tenants/{tenantId}/work-items", {
            params: {
              header: {
                "Idempotency-Key": wikiLivingActionIdempotencyKey(
                  "dispatch-issue",
                  documentId,
                  selectedAgent.actor.id,
                  nonce,
                ),
              },
              path: { tenantId },
            },
            body: {
              assignee_actor_ids: [selectedAgent.actor.id],
              description: payload.issueDescription,
              kind: "issue",
              origin_room_id: directRoom.id,
              priority: "medium",
              title: payload.issueTitle,
            },
          }),
        );
        body = `${payload.chatMessage}\n${t(m.dispatchWorkItemIdLine, { id: created.id })}`;
      }

      await roomMessageSender(client).createMessage({
        attachments: [],
        body,
        idempotencyKey: wikiLivingActionIdempotencyKey(
          "dispatch-chat",
          documentId,
          directRoom.id,
          nonce,
        ),
        mentions: [],
        roomId: directRoom.id,
      });

      await queryClient.invalidateQueries({
        queryKey: tenantRoomsQueryOptions(client, tenantId).queryKey,
      });
      return {
        agentName: selectedAgent.actor.display_name,
        roomId: directRoom.id,
      };
    },
    onSuccess: ({ roomId }) => {
      onClose();
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`,
      );
    },
    onSettled: () => {
      dispatchInFlightRef.current = false;
    },
  });

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (
      !selectedAgent ||
      !instruction.trim() ||
      dispatchInFlightRef.current ||
      dispatchMutation.isPending
    ) {
      return;
    }
    dispatchInFlightRef.current = true;
    dispatchMutation.mutate();
  }

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(m.dispatchDialogDescription)}
      footer={
        <>
          <Button onClick={onClose} size="compact" tone="secondary">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={!selectedAgent || !instruction.trim()}
            form="wiki-dispatch-form"
            loading={dispatchMutation.isPending}
            size="compact"
            tone="primary"
            type="submit"
          >
            <Icon icon={SentIcon} size={14} />
            {dispatchMutation.isPending
              ? t(m.dispatching)
              : t(m.dispatchSubmit)}
          </Button>
        </>
      }
      onClose={onClose}
      size="md"
      title={t(m.dispatchDialogTitle)}
    >
      <form
        className="flex flex-col gap-3 px-5 pt-1 pb-2"
        id="wiki-dispatch-form"
        onSubmit={handleSubmit}
      >
        <WikiContextSummaryCard
          isError={markdownQuery.isError}
          isPending={markdownQuery.isPending}
          markdown={markdownQuery.data}
          title={title}
        />

        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium text-foreground">
            {t(m.dispatchAgentLabel)}
          </span>
          {agentsQuery.isPending ? (
            <div className="flex items-center gap-2 text-xs text-app-muted">
              <Spinner size={14} />
              <span>{t(m.dispatchLoadingAgents)}</span>
            </div>
          ) : agentsQuery.error ? (
            <p className="text-xs text-app-danger" role="alert">
              {t(m.dispatchAgentsUnavailable)}
            </p>
          ) : specialistAgents.length === 0 ? (
            <p className="rounded-lg border border-border bg-[var(--app-status-neutral-surface)] px-3 py-2 text-xs text-app-muted">
              {t(m.dispatchNoAgents)}
            </p>
          ) : (
            <Select
              aria-label={t(m.dispatchAgentLabel)}
              onValueChange={setSelectedActorId}
              placeholder={t(m.dispatchAgentPlaceholder)}
              value={effectiveActorId}
            >
              {specialistAgents.map((agent) => (
                <SelectItem key={agent.actor.id} value={agent.actor.id}>
                  {agent.actor.display_name}
                </SelectItem>
              ))}
            </Select>
          )}
          {selectedAgent?.description ? (
            <p className="line-clamp-2 text-xs text-app-muted">
              {selectedAgent.description}
            </p>
          ) : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            className="text-sm font-medium text-foreground"
            htmlFor="wiki-dispatch-instruction"
          >
            {t(m.dispatchInstructionLabel)}
          </label>
          <input
            className={fieldControlClassName}
            id="wiki-dispatch-instruction"
            onChange={(event) => setInstruction(event.target.value)}
            placeholder={t(m.dispatchInstructionPlaceholder)}
            type="text"
            value={instruction}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium text-foreground">
            {t(m.dispatchModeLabel)}
          </span>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              aria-pressed={deliveryMode === "direct_chat"}
              className={`flex flex-col items-start gap-1 rounded-lg border p-2.5 text-left transition-colors ${
                deliveryMode === "direct_chat"
                  ? "border-primary bg-secondary/70 text-foreground"
                  : "border-border bg-app-surface text-app-muted hover:bg-accent"
              }`}
              onClick={() => setDeliveryMode("direct_chat")}
              type="button"
            >
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Icon icon={BubbleChatIcon} size={14} />
                {t(m.dispatchModeDirectChat)}
              </span>
              <span className="text-[11px] leading-snug text-app-muted">
                {t(m.dispatchModeDirectChatHint)}
              </span>
            </button>
            <button
              aria-pressed={deliveryMode === "issue"}
              className={`flex flex-col items-start gap-1 rounded-lg border p-2.5 text-left transition-colors ${
                deliveryMode === "issue"
                  ? "border-primary bg-secondary/70 text-foreground"
                  : "border-border bg-app-surface text-app-muted hover:bg-accent"
              }`}
              onClick={() => setDeliveryMode("issue")}
              type="button"
            >
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Icon icon={TaskAdd01Icon} size={14} />
                {t(m.dispatchModeIssue)}
              </span>
              <span className="text-[11px] leading-snug text-app-muted">
                {t(m.dispatchModeIssueHint)}
              </span>
            </button>
          </div>
        </div>

        {dispatchMutation.isError ? (
          <p className="text-xs text-app-danger" role="alert">
            {dispatchMutation.error.message || t(m.dispatchFailed)}
          </p>
        ) : null}
      </form>
    </ModalDialog>
  );
}
