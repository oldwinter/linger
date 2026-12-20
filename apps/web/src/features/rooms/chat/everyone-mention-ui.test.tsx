import { createRef } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EVERYONE_ZH_KEYWORD } from "@/features/teamhub/everyone-mention";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

import {
  MessageComposer,
  showsNoAgentMentionHint,
  type MessageComposerHandle,
} from "./message-composer";
import { MessageMarkdown } from "./message-markdown";

const tenantId = "tenant_acme";
const alphaAgent: TeamHubActorRef = {
  id: "actor_agent_alpha",
  tenant_id: tenantId,
  kind: "agent",
  display_name: "Alpha Bot",
};
const betaAgent: TeamHubActorRef = {
  id: "actor_agent_beta",
  tenant_id: tenantId,
  kind: "agent",
  display_name: "Beta Bot",
};

describe("Group @everyone composer picker and bubble rendering", () => {
  afterEach(() => {
    cleanup();
  });

  it("pins @everyone at the top of @ autocomplete in Group Rooms, supports English & Chinese filtering, and selects via Enter", async () => {
    const onSend = vi.fn();
    render(
      <MessageComposer
        everyoneMentionAgentCount={2}
        everyoneMentionEnabled
        hasAgentMembers
        mentionOptions={[alphaAgent, betaAgent]}
        onSend={onSend}
      />,
    );

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(textarea, {
      target: { selectionEnd: 1, selectionStart: 1, value: "@" },
    });

    const options = await screen.findAllByRole("option");
    expect(options[0]?.dataset.testid).toBe("mention-option-everyone");
    expect(options[0]?.textContent).toContain("@everyone");
    expect(options[0]?.textContent).toContain("Notify all 2 Agents");

    // Search via Chinese alias matches @everyone.
    const zhQuery = `@${EVERYONE_ZH_KEYWORD}`;
    fireEvent.change(textarea, {
      target: {
        selectionEnd: zhQuery.length,
        selectionStart: zhQuery.length,
        value: zhQuery,
      },
    });
    expect(screen.getByTestId("mention-option-everyone")).toBeTruthy();

    // Select via Enter inserts "@everyone ".
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => {
      expect(textarea.value).toBe("@everyone ");
    });

    // No false "No Agent is mentioned" hint once @everyone is in the draft.
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("omits @everyone in Direct Rooms when everyoneMentionEnabled is false", async () => {
    render(
      <MessageComposer
        everyoneMentionEnabled={false}
        mentionOptions={[alphaAgent]}
        onSend={vi.fn()}
      />,
    );

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(textarea, {
      target: { selectionEnd: 1, selectionStart: 1, value: "@" },
    });

    await screen.findAllByRole("option");
    expect(screen.queryByTestId("mention-option-everyone")).toBeNull();
  });

  it("exposes insertEveryoneMention on MessageComposerHandle", async () => {
    const ref = createRef<MessageComposerHandle>();
    render(
      <MessageComposer
        everyoneMentionAgentCount={2}
        everyoneMentionEnabled
        mentionOptions={[alphaAgent, betaAgent]}
        onSend={vi.fn()}
        ref={ref}
      />,
    );

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    ref.current?.insertEveryoneMention();
    await waitFor(() => {
      expect(textarea.value).toBe("@everyone ");
    });
  });

  it("suppresses showsNoAgentMentionHint only when everyoneMentionEnabled and a valid token exists", () => {
    expect(
      showsNoAgentMentionHint({
        body: "@everyone check build",
        documentContextCount: 0,
        everyoneMentionEnabled: true,
        fileCount: 0,
        hasAgentMembers: true,
        mentions: [],
        voiceModeEntered: false,
      }),
    ).toBe(false);

    expect(
      showsNoAgentMentionHint({
        body: `@${EVERYONE_ZH_KEYWORD} check build`,
        documentContextCount: 0,
        everyoneMentionEnabled: true,
        fileCount: 0,
        hasAgentMembers: true,
        mentions: [],
        voiceModeEntered: false,
      }),
    ).toBe(false);

    expect(
      showsNoAgentMentionHint({
        body: "Use `@everyone` in docs",
        documentContextCount: 0,
        everyoneMentionEnabled: true,
        fileCount: 0,
        hasAgentMembers: true,
        mentions: [],
        voiceModeEntered: false,
      }),
    ).toBe(true);
  });

  it("highlights @everyone and Chinese alias in MessageMarkdown only for Human broadcast messages outside code/emails", () => {
    const zhAll = `@${EVERYONE_ZH_KEYWORD}`;
    const { container, rerender } = render(
      <MessageMarkdown
        authorKind="human"
        body={`@everyone and ${zhAll} please check \`@everyone\` and foo@everyone.com`}
        mentionEveryone
      />,
    );

    const marks = container.querySelectorAll(
      'mark.everyone-mention[data-reference-kind="everyone"]',
    );
    expect([...marks].map((node) => node.textContent)).toEqual([
      "@everyone",
      zhAll,
    ]);

    // Agent message or mentionEveryone=false must never render @everyone highlight.
    rerender(
      <MessageMarkdown
        authorKind="agent"
        body="@everyone hello"
        mentionEveryone
      />,
    );
    expect(
      container.querySelector('mark[data-reference-kind="everyone"]'),
    ).toBeNull();

    rerender(
      <MessageMarkdown
        authorKind="human"
        body="@everyone hello"
        mentionEveryone={false}
      />,
    );
    expect(
      container.querySelector('mark[data-reference-kind="everyone"]'),
    ).toBeNull();
  });
});
