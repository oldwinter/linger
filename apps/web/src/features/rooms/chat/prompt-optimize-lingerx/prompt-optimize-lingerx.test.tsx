import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import {
  clearRoomPrivacyChannelStoreForTest,
  setRoomPrivacyChannelStatus,
} from "@/features/local-jury/room-privacy-channel-store";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhPromptShard from "@/i18n/locales/lingerx/prompt-optimize-lingerx.zh-CN.json";
import type { RoomComposerDocumentReference } from "../../room-drafts";
import { MessageComposer, type MessageComposition } from "../message-composer";
import type {
  MessageDocumentOption,
  MessageSkillOption,
} from "../message-composer-references";
import {
  PROMPT_OPTIMIZE_MAX_CHARS,
  type PromptOptimizeRequest,
  type PromptOptimizeResponse,
  type PromptOptimizeRunner,
} from "./prompt-optimize-client";
import { promptOptimizeMessages } from "./prompt-optimize-lingerx.messages";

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

    fireEvent.click(screen.getByTestId("composer-expand-writing-button"));
    const dialog = await screen.findByTestId("composer-focus-sheet");
    const sheetTextarea = within(dialog).getByTestId<HTMLTextAreaElement>(
      "composer-focus-sheet-textarea",
    );
    const sheetOptimize = within(dialog).getByTestId(
      "focus-sheet-prompt-optimize-button",
    );

    fireEvent.click(sheetOptimize);
    await waitFor(() => {
      expect(sheetTextarea.value).toBe(
        "Structured long-form specification prompt.",
      );
    });

    const sheetUndo = within(dialog).getByTestId(
      "focus-sheet-prompt-optimize-undo",
    );
    fireEvent.click(sheetUndo);
    await waitFor(() => {
      expect(sheetTextarea.value).toBe("write a spec for this feature");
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
});
