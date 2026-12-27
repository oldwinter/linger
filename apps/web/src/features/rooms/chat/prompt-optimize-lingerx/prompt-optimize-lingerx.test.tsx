import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createRef, type ReactElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import {
  clearRoomPrivacyChannelStoreForTest,
  setRoomPrivacyChannelStatus,
} from "@/features/local-jury/room-privacy-channel-store";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhPromptShard from "@/i18n/locales/lingerx/prompt-optimize-lingerx.zh-CN.json";
import type { RoomComposerDocumentReference } from "../../room-drafts";
import {
  MessageComposer,
  type MessageComposerHandle,
  type MessageComposition,
} from "../message-composer";
import {
  activeDocumentReferences,
  activeSkillReferences,
  type MessageDocumentOption,
  type MessageSkillOption,
} from "../message-composer-references";
import { activeMessageMentions } from "../message-mentions";
import {
  PROMPT_OPTIMIZE_MAX_CHARS,
  type PromptOptimizeRequest,
  type PromptOptimizeResponse,
  type PromptOptimizeRunner,
} from "./prompt-optimize-client";
import { promptOptimizeMessages } from "./prompt-optimize-lingerx.messages";
import {
  usePromptOptimize,
  type PromptOptimizeDraftTarget,
  type PromptOptimizeResolvedReferences,
} from "./use-prompt-optimize";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function renderComposer(
  ui: ReactElement,
  options?: { readonly airgapEnabled?: boolean },
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <AirgapProvider
        initialState={{
          available: true,
          enabled: options?.airgapEnabled ?? false,
        }}
      >
        {ui}
      </AirgapProvider>
    </QueryClientProvider>,
  );
}

const reviewerAgent: TeamHubActorRef = {
  display_name: "Reviewer",
  id: "agent-reviewer",
  kind: "agent",
  tenant_id: "tenant-1",
};

const specDocument: MessageDocumentOption = {
  documentId: "doc-spec",
  name: "DesignSpec.md",
  tenantId: "tenant-1",
  updatedAt: "2026-12-26T00:00:00Z",
};

const reviewSkill: MessageSkillOption = {
  agent: reviewerAgent,
  description: "Reviews code changes",
  manifestVersion: "1.0.0",
  name: "review",
  skillId: "skill-review",
  structured: true,
};

const defaultScope = {
  accountId: "account-1",
  roomId: "room-1",
  tenantId: "tenant-1",
};

describe("Alma A3 composer prompt optimization", () => {
  afterEach(() => {
    cleanup();
    clearToasts();
    clearRoomPrivacyChannelStoreForTest();
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  it("refines draft in place while preserving mentions, document/skill references, and restores exact snapshot + caret on 1-click Undo", async () => {
    const sentPayloads: MessageComposition[] = [];
    const onSend = vi.fn((composition: MessageComposition) => {
      sentPayloads.push(composition);
    });
    const requests: PromptOptimizeRequest[] = [];
    const runner: PromptOptimizeRunner = vi.fn(async (req) => {
      requests.push(req);
      return {
        model: "localmodels-lib-qwen/qwen",
        prompt:
          "@Reviewer /review Please check @DesignSpec.md and fix the timeout in `auth.ts`.",
      };
    });

    const initialDraft =
      "@Reviewer /review check @DesignSpec.md fix timeout in `auth.ts`";
    const initialDocRefs: RoomComposerDocumentReference[] = [
      { documentId: "doc-spec", occurrence: 0, token: "@DesignSpec.md" },
    ];
    const initialSkillRefs = [
      {
        manifestVersion: "1.0.0",
        skillId: "skill-review",
        target: reviewerAgent.id,
        token: "/review",
      },
    ];

    renderComposer(
      <MessageComposer
        documentOptions={[specDocument]}
        historyScope={defaultScope}
        initialDocumentReferences={initialDocRefs}
        initialMentions={[reviewerAgent]}
        initialSkillReferences={initialSkillRefs}
        initialValue={initialDraft}
        mentionOptions={[reviewerAgent]}
        onSend={onSend}
        promptOptimizeRunner={runner}
        skillOptions={[reviewSkill]}
      />,
    );

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    textarea.focus();
    textarea.setSelectionRange(10, 17);

    const optimizeButton = screen.getByTestId(
      "composer-prompt-optimize-button",
    );
    expect(optimizeButton).toHaveAttribute("aria-label", "Refine wording");
    expect(optimizeButton).not.toHaveAttribute("data-voice-risk");
    expect(screen.queryByTestId("composer-prompt-optimize-undo")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();

    fireEvent.click(optimizeButton);

    await waitFor(() => {
      expect(textarea.value).toBe(
        "@Reviewer /review Please check @DesignSpec.md and fix the timeout in `auth.ts`.",
      );
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Wording refined. Click Undo polish to restore the original.",
    );
    expect(requests).toEqual([
      { mode: "chat", prompt: initialDraft, room_id: "room-1" },
    ]);

    // Undo button appears immediately to the left of Sparkles button.
    const undoButton = screen.getByTestId("composer-prompt-optimize-undo");
    expect(undoButton).toHaveAttribute("aria-label", "Undo polish");
    expect(undoButton).not.toHaveAttribute("data-voice-risk");

    // 1-click Undo restores exact text, caret selection, and structured references.
    fireEvent.click(undoButton);
    await waitFor(() => {
      expect(textarea.value).toBe(initialDraft);
      expect(textarea.selectionStart).toBe(10);
      expect(textarea.selectionEnd).toBe(17);
    });
    expect(screen.queryByTestId("composer-prompt-optimize-undo")).toBeNull();

    // Send verifies mentions, documentReferences, and skillReferences survived intact.
    fireEvent.click(screen.getByTestId("composer-send-button"));
    await waitFor(() => expect(sentPayloads).toHaveLength(1));
    expect(sentPayloads[0]!.mentions.map((item) => item.id)).toEqual([
      reviewerAgent.id,
    ]);
    expect(
      sentPayloads[0]!.documentReferences?.map((item) => item.documentId),
    ).toEqual(["doc-spec"]);
    expect(
      sentPayloads[0]!.skillReferences?.map((item) => item.skillId),
    ).toEqual(["skill-review"]);
  });

  it.each([
    "@Alex Please review @DesignSpec.md.",
    "@Alex Chen Please review @DesignSpec.",
    "@Alex Chen Please review @DesignSpec.md with @everyone.",
  ])(
    "keeps the original draft and structured payload for an incompatible rewrite: %s",
    async (prompt) => {
      const actor = { ...reviewerAgent, display_name: "Alex Chen" };
      const body = "@Alex Chen check @DesignSpec.md";
      const documentReferences = [
        { documentId: specDocument.documentId, token: "@DesignSpec.md" },
      ];
      const onSend = vi.fn();
      renderComposer(
        <MessageComposer
          documentOptions={[specDocument]}
          historyScope={defaultScope}
          initialDocumentReferences={documentReferences}
          initialMentions={[actor]}
          initialValue={body}
          mentionOptions={[actor]}
          onSend={onSend}
          promptOptimizeRunner={async () => ({ model: "mock", prompt })}
        />,
      );
      await act(async () => {
        fireEvent.click(screen.getByTestId("composer-prompt-optimize-button"));
      });
      expect(screen.getByRole("textbox")).toHaveValue(body);
      expect(screen.queryByTestId("composer-prompt-optimize-undo")).toBeNull();
      expect(onSend).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("composer-send-button"));
      expect(onSend).toHaveBeenCalledWith(
        expect.objectContaining({
          body,
          mentions: [actor],
          documentReferences,
        }),
      );
    },
  );

  it("rejects rewrites that swap overlapping multi-word and single-word actor mentions", async () => {
    const alexChen: TeamHubActorRef = {
      ...reviewerAgent,
      display_name: "Alex Chen",
      id: "agent-alex-chen",
    };
    const alexShort: TeamHubActorRef = {
      ...reviewerAgent,
      display_name: "Alex",
      id: "agent-alex",
    };
    const body = "@Alex Chen review this, then ask @Alex to approve";
    const onSend = vi.fn();
    renderComposer(
      <MessageComposer
        historyScope={defaultScope}
        initialMentions={[alexChen, alexShort]}
        initialValue={body}
        mentionOptions={[alexChen, alexShort]}
        onSend={onSend}
        promptOptimizeRunner={async () => ({
          model: "mock",
          prompt: "@Alex review this, then ask @Alex Chen to approve.",
        })}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-prompt-optimize-button"));
    });
    expect(screen.getByRole("textbox")).toHaveValue(body);
    expect(screen.queryByTestId("composer-prompt-optimize-undo")).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("rejects actor identity downgrade in MessageComposer when prefix-colliding @Alex and @Alex Chen coexist", async () => {
    const alexChen: TeamHubActorRef = {
      ...reviewerAgent,
      display_name: "Alex Chen",
      id: "agent-alex-chen",
    };
    const alexShort: TeamHubActorRef = {
      ...reviewerAgent,
      display_name: "Alex",
      id: "agent-alex",
    };
    const body = "@Alex Chen check @DesignSpec.md";
    const documentReferences: RoomComposerDocumentReference[] = [
      {
        documentId: specDocument.documentId,
        occurrence: 0,
        token: "@DesignSpec.md",
      },
    ];
    const onSend = vi.fn();

    renderComposer(
      <MessageComposer
        documentOptions={[specDocument]}
        historyScope={defaultScope}
        initialDocumentReferences={documentReferences}
        initialMentions={[alexChen]}
        initialValue={body}
        mentionOptions={[alexChen, alexShort]}
        onSend={onSend}
        promptOptimizeRunner={async () => ({
          model: "mock",
          prompt: "@Alex Please review @DesignSpec.md",
        })}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-prompt-optimize-button"));
    });

    expect(screen.getByRole("textbox")).toHaveValue(body);
    expect(screen.queryByTestId("composer-prompt-optimize-undo")).toBeNull();
    expect(getToastsSnapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: translate(promptOptimizeMessages.failedToast),
          tone: "neutral",
        }),
      ]),
    );
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("composer-send-button"));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        body,
        documentReferences,
        mentions: [alexChen],
      }),
    );
  });

  it("rejects disambiguated actor token, document occurrence/target, and skill target changes while allowing equivalent rewrites in MessageComposer", async () => {
    const alexChen: TeamHubActorRef = {
      ...reviewerAgent,
      display_name: "Alex Chen",
      id: "agent-alex-chen",
    };
    const alexShort: TeamHubActorRef = {
      ...reviewerAgent,
      display_name: "Alex",
      id: "agent-alex",
    };
    const apiSpecDocument: MessageDocumentOption = {
      documentId: "doc-api",
      name: "ApiSpec.md",
      tenantId: "tenant-1",
      updatedAt: "2026-12-26T00:00:00Z",
    };
    const alexChenReviewSkill: MessageSkillOption = {
      ...reviewSkill,
      agent: alexChen,
    };
    const alexShortReviewSkill: MessageSkillOption = {
      ...reviewSkill,
      agent: alexShort,
    };

    // 1. Disambiguated colliding-name actor token downgraded to bare @Alex.
    const alexMac: TeamHubActorRef = {
      ...reviewerAgent,
      display_name: "Alex",
      id: "agent-alex-mac",
    };
    const alexLinux: TeamHubActorRef = {
      ...reviewerAgent,
      display_name: "Alex",
      id: "agent-alex-linux",
    };
    const disambiguatedBody = "@Alex (Mac) check @DesignSpec.md";
    const disambiguatedSend = vi.fn();
    renderComposer(
      <MessageComposer
        documentOptions={[specDocument]}
        historyScope={defaultScope}
        initialDocumentReferences={[
          {
            documentId: specDocument.documentId,
            occurrence: 0,
            token: "@DesignSpec.md",
          },
        ]}
        initialMentions={[alexMac]}
        initialMentionTokens={{ [alexMac.id]: "@Alex (Mac)" }}
        initialValue={disambiguatedBody}
        mentionOptions={[alexMac, alexLinux]}
        onSend={disambiguatedSend}
        promptOptimizeRunner={async () => ({
          model: "mock",
          prompt: "@Alex Please review @DesignSpec.md",
        })}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-prompt-optimize-button"));
    });
    expect(screen.getByRole("textbox")).toHaveValue(disambiguatedBody);
    expect(screen.queryByTestId("composer-prompt-optimize-undo")).toBeNull();
    fireEvent.click(screen.getByTestId("composer-send-button"));
    await waitFor(() => expect(disambiguatedSend).toHaveBeenCalledTimes(1));
    expect(disambiguatedSend).toHaveBeenCalledWith(
      expect.objectContaining({
        body: disambiguatedBody,
        mentions: [alexMac],
        mentionTokens: { [alexMac.id]: "@Alex (Mac)" },
      }),
    );

    // 2. Document occurrence shift (only second occurrence linked) is rejected.
    cleanup();
    clearToasts();
    const docOccurrenceBody =
      "Compare literal @DesignSpec.md with linked @DesignSpec.md";
    const docOccurrenceRefs: RoomComposerDocumentReference[] = [
      {
        documentId: specDocument.documentId,
        occurrence: 1,
        token: "@DesignSpec.md",
      },
    ];
    const docOccurrenceSend = vi.fn();
    renderComposer(
      <MessageComposer
        documentOptions={[specDocument]}
        historyScope={defaultScope}
        initialDocumentReferences={docOccurrenceRefs}
        initialValue={docOccurrenceBody}
        onSend={docOccurrenceSend}
        promptOptimizeRunner={async () => ({
          model: "mock",
          prompt: "Please review @DesignSpec.md.",
        })}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-prompt-optimize-button"));
    });
    expect(screen.getByRole("textbox")).toHaveValue(docOccurrenceBody);
    expect(screen.queryByTestId("composer-prompt-optimize-undo")).toBeNull();
    fireEvent.click(screen.getByTestId("composer-send-button"));
    await waitFor(() => expect(docOccurrenceSend).toHaveBeenCalledTimes(1));
    expect(docOccurrenceSend).toHaveBeenCalledWith(
      expect.objectContaining({
        body: docOccurrenceBody,
        documentReferences: docOccurrenceRefs,
      }),
    );

    // 3. Swapping two distinct document targets is rejected.
    cleanup();
    clearToasts();
    const twoDocBody = "@Alex Chen check @DesignSpec.md against @ApiSpec.md";
    const twoDocRefs: RoomComposerDocumentReference[] = [
      {
        documentId: specDocument.documentId,
        occurrence: 0,
        token: "@DesignSpec.md",
      },
      {
        documentId: apiSpecDocument.documentId,
        occurrence: 0,
        token: "@ApiSpec.md",
      },
    ];
    const twoDocSend = vi.fn();
    renderComposer(
      <MessageComposer
        documentOptions={[specDocument, apiSpecDocument]}
        historyScope={defaultScope}
        initialDocumentReferences={twoDocRefs}
        initialMentions={[alexChen]}
        initialValue={twoDocBody}
        mentionOptions={[alexChen, alexShort]}
        onSend={twoDocSend}
        promptOptimizeRunner={async () => ({
          model: "mock",
          prompt: "@Alex Chen check @ApiSpec.md against @DesignSpec.md.",
        })}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-prompt-optimize-button"));
    });
    expect(screen.getByRole("textbox")).toHaveValue(twoDocBody);
    expect(screen.queryByTestId("composer-prompt-optimize-undo")).toBeNull();
    fireEvent.click(screen.getByTestId("composer-send-button"));
    await waitFor(() => expect(twoDocSend).toHaveBeenCalledTimes(1));
    expect(twoDocSend).toHaveBeenCalledWith(
      expect.objectContaining({
        body: twoDocBody,
        documentReferences: twoDocRefs,
        mentions: [alexChen],
      }),
    );

    // 4. Skill target shift (moving /review from @Alex Chen to @Alex) is rejected.
    cleanup();
    clearToasts();
    const skillBody =
      "@Alex Chen /review check @DesignSpec.md and notify @Alex";
    const docRefs: RoomComposerDocumentReference[] = [
      {
        documentId: specDocument.documentId,
        occurrence: 0,
        token: "@DesignSpec.md",
      },
    ];
    const skillRefs = [
      {
        manifestVersion: "1.0.0",
        skillId: "skill-review",
        target: alexChen.id,
        token: "/review",
      },
    ];
    const skillRejectSend = vi.fn();
    renderComposer(
      <MessageComposer
        documentOptions={[specDocument]}
        historyScope={defaultScope}
        initialDocumentReferences={docRefs}
        initialMentions={[alexChen, alexShort]}
        initialSkillReferences={skillRefs}
        initialValue={skillBody}
        mentionOptions={[alexChen, alexShort]}
        onSend={skillRejectSend}
        promptOptimizeRunner={async () => ({
          model: "mock",
          prompt: "@Alex Chen check @DesignSpec.md and notify @Alex /review.",
        })}
        skillOptions={[alexChenReviewSkill, alexShortReviewSkill]}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-prompt-optimize-button"));
    });
    expect(screen.getByRole("textbox")).toHaveValue(skillBody);
    expect(screen.queryByTestId("composer-prompt-optimize-undo")).toBeNull();
    expect(getToastsSnapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: translate(promptOptimizeMessages.failedToast),
          tone: "neutral",
        }),
      ]),
    );
    fireEvent.click(screen.getByTestId("composer-send-button"));
    await waitFor(() => expect(skillRejectSend).toHaveBeenCalledTimes(1));
    expect(skillRejectSend).toHaveBeenCalledWith(
      expect.objectContaining({
        body: skillBody,
        documentReferences: docRefs,
        mentions: [alexChen, alexShort],
        skillReferences: skillRefs,
      }),
    );

    // 5. Valid rewrite preserving identical actor, document, and skill targets applies cleanly.
    cleanup();
    clearToasts();
    const refinedSkillBody =
      "@Alex Chen /review Please review @DesignSpec.md carefully and notify @Alex.";
    const validSend = vi.fn();
    renderComposer(
      <MessageComposer
        documentOptions={[specDocument]}
        historyScope={defaultScope}
        initialDocumentReferences={docRefs}
        initialMentions={[alexChen, alexShort]}
        initialSkillReferences={skillRefs}
        initialValue={skillBody}
        mentionOptions={[alexChen, alexShort]}
        onSend={validSend}
        promptOptimizeRunner={async () => ({
          model: "mock",
          prompt: refinedSkillBody,
        })}
        skillOptions={[alexChenReviewSkill, alexShortReviewSkill]}
      />,
    );
    fireEvent.click(screen.getByTestId("composer-prompt-optimize-button"));
    await waitFor(() => {
      expect(screen.getByRole("textbox")).toHaveValue(refinedSkillBody);
    });
    expect(screen.getByTestId("composer-prompt-optimize-undo")).toBeVisible();
    fireEvent.click(screen.getByTestId("composer-send-button"));
    await waitFor(() => expect(validSend).toHaveBeenCalledTimes(1));
    expect(validSend).toHaveBeenCalledWith(
      expect.objectContaining({
        body: refinedSkillBody,
        documentReferences: docRefs,
        mentions: [alexChen, alexShort],
        skillReferences: skillRefs,
      }),
    );
  });

  it("invalidates an outstanding refinement when an imperative clear is followed by identical text", async () => {
    const ref = createRef<MessageComposerHandle>();
    const deferred = createDeferred<PromptOptimizeResponse>();
    const body = "Review the draft";
    const onSend = vi.fn();
    renderComposer(
      <MessageComposer
        ref={ref}
        historyScope={defaultScope}
        initialValue={body}
        onSend={onSend}
        promptOptimizeRunner={() => deferred.promise}
      />,
    );
    fireEvent.click(screen.getByTestId("composer-prompt-optimize-button"));
    act(() => ref.current!.clearDraft());
    act(() => ref.current!.replaceBody(body));
    await act(async () =>
      deferred.resolve({ model: "mock", prompt: "Old response" }),
    );
    expect(screen.getByRole("textbox")).toHaveValue(body);
    expect(screen.queryByTestId("composer-prompt-optimize-undo")).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("aborts in-flight optimization on second click without showing an error toast", async () => {
    const deferred = createDeferred<PromptOptimizeResponse>();
    let capturedSignal: AbortSignal | undefined;
    const runner: PromptOptimizeRunner = vi.fn((_req, signal) => {
      capturedSignal = signal;
      return deferred.promise;
    });

    renderComposer(
      <MessageComposer
        historyScope={defaultScope}
        initialValue="help summarize this"
        onSend={vi.fn()}
        promptOptimizeRunner={runner}
      />,
    );

    const button = screen.getByTestId("composer-prompt-optimize-button");
    fireEvent.click(button);

    expect(button).toHaveAttribute("data-optimizing", "true");
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAttribute("aria-label", "Cancel refining");
    expect(capturedSignal?.aborted).toBe(false);

    // Second click immediately cancels and aborts the AbortSignal.
    fireEvent.click(button);
    expect(capturedSignal?.aborted).toBe(true);
    expect(button).toHaveAttribute("data-optimizing", "false");
    expect(button).toHaveAttribute("aria-label", "Refine wording");

    // Even if the stale promise resolves later, it is ignored cleanly.
    await act(async () => {
      deferred.resolve({ model: "m", prompt: "Should never overwrite" });
      await Promise.resolve();
    });
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    expect(textarea.value).toBe("help summarize this");
    expect(getToastsSnapshot()).toHaveLength(0);
  });

  it("discards late response if user edits draft in flight and clears Undo after manual edit or send", async () => {
    const deferred = createDeferred<PromptOptimizeResponse>();
    let callIndex = 0;
    const runner: PromptOptimizeRunner = vi.fn(async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return deferred.promise;
      }
      return {
        model: "m",
        prompt: "Refined version ready to edit",
      };
    });

    renderComposer(
      <MessageComposer
        historyScope={defaultScope}
        initialValue="initial rough draft"
        onSend={vi.fn()}
        promptOptimizeRunner={runner}
      />,
    );

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const button = screen.getByTestId("composer-prompt-optimize-button");

    // Start optimization, then manually edit while in flight.
    fireEvent.click(button);
    fireEvent.change(textarea, {
      target: {
        selectionStart: 23,
        value: "user rewrote this draft",
      },
    });

    await act(async () => {
      deferred.resolve({ model: "m", prompt: "Stale server rewrite" });
      await Promise.resolve();
    });
    expect(textarea.value).toBe("user rewrote this draft");
    expect(screen.queryByTestId("composer-prompt-optimize-undo")).toBeNull();

    // Second optimization succeeds -> Undo appears -> manual edit clears Undo.
    fireEvent.click(button);
    await waitFor(() => {
      expect(textarea.value).toBe("Refined version ready to edit");
    });
    expect(screen.getByTestId("composer-prompt-optimize-undo")).toBeVisible();

    fireEvent.change(textarea, {
      target: {
        selectionStart: 30,
        value: "Refined version ready to edit!",
      },
    });
    expect(screen.queryByTestId("composer-prompt-optimize-undo")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("hides the inline optimize button when the draft is empty and reveals it once the user types", () => {
    renderComposer(
      <MessageComposer
        historyScope={defaultScope}
        onSend={vi.fn()}
        promptOptimizeRunner={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("composer-prompt-optimize-button")).toBeNull();

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    fireEvent.change(textarea, { target: { value: "   " } });
    expect(screen.queryByTestId("composer-prompt-optimize-button")).toBeNull();

    fireEvent.change(textarea, { target: { value: "Draft a release update" } });
    expect(screen.getByTestId("composer-prompt-optimize-button")).toBeVisible();

    fireEvent.change(textarea, { target: { value: "" } });
    expect(screen.queryByTestId("composer-prompt-optimize-button")).toBeNull();
  });

  it("shares optimize and undo controls inside Focus Writing Sheet", async () => {
    const runner: PromptOptimizeRunner = vi.fn(async () => ({
      model: "m",
      prompt: "Structured long-form specification prompt.",
    }));

    renderComposer(
      <MessageComposer
        historyScope={defaultScope}
        initialValue="write a spec for this feature"
        onSend={vi.fn()}
        promptOptimizeRunner={runner}
      />,
    );

    const inlineTextarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    inlineTextarea.focus();
    fireEvent.keyDown(inlineTextarea, {
      key: "E",
      metaKey: true,
      shiftKey: true,
    });
    const dialog = await screen.findByTestId("composer-focus-sheet");
    const sheetTextarea = within(dialog).getByTestId<HTMLTextAreaElement>(
      "composer-focus-sheet-textarea",
    );
    const sheetOptimize = within(dialog).getByTestId(
      "focus-sheet-prompt-optimize-button",
    );

    sheetTextarea.setSelectionRange(3, 7);
    fireEvent.click(sheetOptimize);
    await waitFor(() => {
      expect(sheetTextarea.value).toBe(
        "Structured long-form specification prompt.",
      );
    });

    expect(sheetTextarea).toHaveFocus();
    const sheetUndo = within(dialog).getByTestId(
      "focus-sheet-prompt-optimize-undo",
    );
    // Simulate keyboard activation where focus moved to the Undo button before clicking.
    sheetUndo.focus();
    fireEvent.click(sheetUndo);
    await waitFor(() => {
      expect(sheetTextarea.value).toBe("write a spec for this feature");
      expect(sheetTextarea).toHaveFocus();
      expect([
        sheetTextarea.selectionStart,
        sheetTextarea.selectionEnd,
      ]).toEqual([3, 7]);
    });
  });

  it("forces local_only=true under Air-Gap and Privacy Shield local channel, keeping draft and showing gentle toast when no local model is loaded", async () => {
    await setLanguage("zh-CN");
    const requests: PromptOptimizeRequest[] = [];
    const runner: PromptOptimizeRunner = vi.fn(async (req) => {
      requests.push(req);
      throw new TeamHubError({
        code: "LOCAL_MODEL_UNAVAILABLE",
        message: "A local model is required",
        status: 503,
      });
    });

    renderComposer(
      <MessageComposer
        historyScope={defaultScope}
        initialValue="keep my offline draft intact"
        onSend={vi.fn()}
        promptOptimizeRunner={runner}
      />,
      { airgapEnabled: true },
    );

    const button = screen.getByTestId("composer-prompt-optimize-button");
    expect(button).toHaveAttribute(
      "aria-label",
      zhPromptShard.promptOptimizeLingerx.optimizeLabel,
    );
    fireEvent.click(button);

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.local_only).toBe(true);
    await waitFor(() =>
      expect(
        getToastsSnapshot().some(
          (toast) =>
            toast.message ===
            zhPromptShard.promptOptimizeLingerx.localModelRequiredToast,
        ),
      ).toBe(true),
    );
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(textarea.value).toBe("keep my offline draft intact");

    // Also verify Privacy Shield local channel forces local_only=true even when Air-Gap is off.
    cleanup();
    clearToasts();
    requests.length = 0;
    setRoomPrivacyChannelStatus("room-local", { kind: "local" });

    renderComposer(
      <MessageComposer
        historyScope={{ ...defaultScope, roomId: "room-local" }}
        initialValue="private local room draft"
        onSend={vi.fn()}
        promptOptimizeRunner={runner}
      />,
      { airgapEnabled: false },
    );

    fireEvent.click(screen.getByTestId("composer-prompt-optimize-button"));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.local_only).toBe(true);
    await waitFor(() =>
      expect(
        getToastsSnapshot().some(
          (toast) =>
            toast.message ===
            zhPromptShard.promptOptimizeLingerx.privacyLocalModelRequiredToast,
        ),
      ).toBe(true),
    );
  });

  it("blocks over-limit drafts before network call and enforces beginner-friendly zh-CN copy without geek jargon", () => {
    const runner = vi.fn();
    renderComposer(
      <MessageComposer
        historyScope={defaultScope}
        initialValue={"x".repeat(PROMPT_OPTIMIZE_MAX_CHARS + 1)}
        onSend={vi.fn()}
        promptOptimizeRunner={runner}
      />,
    );

    fireEvent.click(screen.getByTestId("composer-prompt-optimize-button"));
    expect(runner).not.toHaveBeenCalled();
    expect(getToastsSnapshot()).toHaveLength(1);

    // 1:1 key parity and beginner-friendly terminology checks on the zh-CN shard.
    const enKeys = Object.keys(promptOptimizeMessages).sort();
    const zhEntries = zhPromptShard.promptOptimizeLingerx;
    expect(Object.keys(zhEntries).sort()).toEqual(enKeys);

    const forbiddenJargon = [
      /prompt\s*engineering/i,
      /\btoken\b/i,
      /\bllm\b/i,
      /\btemperature\b/i,
      /\u6e29\u5ea6/u,
    ];
    for (const value of Object.values(zhEntries)) {
      for (const pattern of forbiddenJargon) {
        expect(value).not.toMatch(pattern);
      }
    }
  });

  it("clears undoSnapshot and prevents restoring Room A text/mentions/references when switching to Room B with matching draft text on the same composer instance", async () => {
    const sharedRefinedText =
      "@Reviewer /review Shared refined wording present in both rooms @DesignSpec.md";
    const roomAOriginalDraft =
      "@Reviewer /review Room A secret draft @DesignSpec.md";
    const roomADocRefs: RoomComposerDocumentReference[] = [
      { documentId: "doc-spec", occurrence: 0, token: "@DesignSpec.md" },
    ];
    const roomASkillRefs = [
      {
        manifestVersion: "1.0.0",
        skillId: "skill-review",
        target: reviewerAgent.id,
        token: "/review",
      },
    ];

    const bodyRef = { current: roomAOriginalDraft };
    const selectedMentionsRef = { current: [reviewerAgent] };
    const selectedMentionTokensRef = {
      current: { [reviewerAgent.id]: "@Reviewer" },
    };
    const selectedDocumentsRef = { current: [...roomADocRefs] };
    const selectedSkillsRef = { current: [...roomASkillRefs] };
    const pendingCaretRef = { current: null as number | null };
    const textareaRef = { current: null as HTMLTextAreaElement | null };

    let currentBody = roomAOriginalDraft;
    const updateBody = vi.fn((next: string) => {
      currentBody = next;
      bodyRef.current = next;
    });
    const resolveReferences = vi.fn(
      (nextBody: string): PromptOptimizeResolvedReferences => {
        const selectedMentions = activeMessageMentions(
          nextBody,
          selectedMentionsRef.current,
          selectedMentionTokensRef.current,
        );
        return {
          documentReferences: activeDocumentReferences(
            nextBody,
            selectedDocumentsRef.current,
          ),
          selectedMentions,
          skillReferences: activeSkillReferences(
            nextBody,
            selectedSkillsRef.current,
            selectedMentions,
            undefined,
            selectedMentionTokensRef.current,
          ),
        };
      },
    );

    const makeDraft = (): PromptOptimizeDraftTarget => ({
      body: currentBody,
      bodyRef,
      pendingCaretRef,
      selectedDocumentsRef,
      selectedMentionsRef,
      selectedMentionTokensRef,
      selectedSkillsRef,
      textareaRef,
      updateBody,
    });

    const runner: PromptOptimizeRunner = vi.fn(async () => ({
      model: "localmodels-lib-qwen/qwen",
      prompt: sharedRefinedText,
    }));

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <AirgapProvider initialState={{ available: true, enabled: false }}>
          {children}
        </AirgapProvider>
      </QueryClientProvider>
    );

    const { result, rerender } = renderHook(
      ({ roomId, tenantId }: { roomId: string; tenantId: string }) =>
        usePromptOptimize({
          disabled: false,
          draft: makeDraft(),
          enabled: true,
          resolveReferences,
          roomId,
          runner,
          tenantId,
        }),
      {
        initialProps: { roomId: "room-a", tenantId: "tenant-1" },
        wrapper,
      },
    );

    // 1. Refine in Room A -> undoSnapshot captured with Room A refs, canUndo becomes true.
    await act(async () => {
      result.current.optimize();
      await Promise.resolve();
    });
    rerender({ roomId: "room-a", tenantId: "tenant-1" });
    expect(resolveReferences).toHaveBeenCalledWith(sharedRefinedText);
    expect(currentBody).toBe(sharedRefinedText);
    expect(result.current.canUndo).toBe(true);

    // 2. Switch same hook instance to Room B while Room B happens to have identical draft text.
    selectedMentionsRef.current = [];
    selectedMentionTokensRef.current = {};
    selectedDocumentsRef.current = [];
    selectedSkillsRef.current = [];
    updateBody.mockClear();

    rerender({ roomId: "room-b", tenantId: "tenant-1" });

    // Undo MUST synchronously be false for Room B and calling undo() must be a no-op.
    expect(result.current.canUndo).toBe(false);
    act(() => {
      result.current.undo();
    });
    expect(updateBody).not.toHaveBeenCalled();
    expect(currentBody).toBe(sharedRefinedText);
    expect(selectedMentionsRef.current).toEqual([]);
    expect(selectedDocumentsRef.current).toEqual([]);
    expect(selectedSkillsRef.current).toEqual([]);

    // 3. Switching back to Room A must NOT resurrect the cleared Room A undoSnapshot.
    rerender({ roomId: "room-a", tenantId: "tenant-1" });
    expect(result.current.canUndo).toBe(false);

    // 4. Switching tenantId on the same roomId also clears undoSnapshot synchronously.
    currentBody = "Tenant 1 draft text";
    bodyRef.current = currentBody;
    rerender({ roomId: "room-a", tenantId: "tenant-1" });
    await act(async () => {
      result.current.optimize();
      await Promise.resolve();
    });
    rerender({ roomId: "room-a", tenantId: "tenant-1" });
    expect(result.current.canUndo).toBe(true);

    rerender({ roomId: "room-a", tenantId: "tenant-2" });
    expect(result.current.canUndo).toBe(false);

    // 5. Switching room while an optimization is in flight aborts and discards late Room A output.
    const deferred = createDeferred<PromptOptimizeResponse>();
    let capturedSignal: AbortSignal | undefined;
    const slowRunner: PromptOptimizeRunner = vi.fn((_req, signal) => {
      capturedSignal = signal;
      return deferred.promise;
    });
    const inFlightBodyRef = { current: "Room A in-flight draft" };
    const inFlightUpdateBody = vi.fn((next: string) => {
      inFlightBodyRef.current = next;
    });
    const slowHook = renderHook(
      ({ roomId }: { roomId: string }) =>
        usePromptOptimize({
          disabled: false,
          draft: {
            body: inFlightBodyRef.current,
            bodyRef: inFlightBodyRef,
            pendingCaretRef: { current: null },
            selectedDocumentsRef: { current: [] },
            selectedMentionsRef: { current: [] },
            selectedMentionTokensRef: { current: {} },
            selectedSkillsRef: { current: [] },
            textareaRef: { current: null },
            updateBody: inFlightUpdateBody,
          },
          enabled: true,
          resolveReferences: () => ({
            documentReferences: [],
            selectedMentions: [],
            skillReferences: [],
          }),
          roomId,
          runner: slowRunner,
          tenantId: "tenant-1",
        }),
      {
        initialProps: { roomId: "room-a" },
        wrapper,
      },
    );

    act(() => {
      slowHook.result.current.optimize();
    });
    expect(slowHook.result.current.optimizing).toBe(true);
    expect(capturedSignal?.aborted).toBe(false);

    slowHook.rerender({ roomId: "room-b" });
    expect(slowHook.result.current.optimizing).toBe(false);
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      deferred.resolve({ model: "m", prompt: "Late Room A overwrite" });
      await Promise.resolve();
    });
    expect(inFlightUpdateBody).not.toHaveBeenCalled();
    expect(slowHook.result.current.canUndo).toBe(false);
  });
});
