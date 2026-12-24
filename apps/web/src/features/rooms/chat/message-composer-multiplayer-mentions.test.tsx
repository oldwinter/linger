import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MessageComposer } from "./message-composer";

const LOCAL_CODEX = {
  display_name: "Codex",
  id: "agent-codex-local",
  kind: "agent" as const,
  tenant_id: "tenant-1",
};

const REMOTE_CODEX = {
  display_name: "Codex",
  id: "agent-codex-remote",
  kind: "agent" as const,
  tenant_id: "tenant-1",
};

describe("MessageComposer multiplayer @ mentions", () => {
  it("disambiguates, searches, highlights, sends, and recalls same-name Agents on local and remote computers", async () => {
    const onSend = vi.fn();
    const mentionComputerIdentities = new Map([
      [
        LOCAL_CODEX.id,
        {
          computer: {
            computerId: "comp-local",
            displayName: "cdddeMac-Mini",
            isRemoteTeammate: false,
            isThisComputer: true,
            online: true,
            shortLabel: "Mac-Mini",
            tone: "local" as const,
          },
          runtimeType: "codex" as const,
        },
      ],
      [
        REMOTE_CODEX.id,
        {
          computer: {
            computerId: "comp-remote",
            displayName: "cdddeMacBook-Pro",
            isRemoteTeammate: false,
            isThisComputer: false,
            online: true,
            shortLabel: "MacBook-Pro",
            tone: "rain" as const,
          },
          runtimeType: "codex" as const,
        },
      ],
    ]);
    const scope = {
      accountId: "account-multi",
      roomId: "room-multi-codex",
      tenantId: "tenant-1",
    };

    const { container, rerender } = render(
      <MessageComposer
        admittableAgentIds={new Set([REMOTE_CODEX.id])}
        historyScope={scope}
        mentionComputerIdentities={mentionComputerIdentities}
        mentionOptions={[LOCAL_CODEX, REMOTE_CODEX]}
        onSend={onSend}
        roomMemberIds={new Set([LOCAL_CODEX.id])}
      />,
    );

    const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(editor, {
      target: { value: "@", selectionStart: 1, selectionEnd: 1 },
    });

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(
      options[0]?.querySelector(
        '[data-agent-host-tag="comp-local"][data-computer-local="true"]',
      ),
    ).toHaveTextContent("Mac-Mini · This computer");
    expect(
      options[1]?.querySelector('[data-agent-host-tag="comp-remote"]'),
    ).toHaveTextContent("MacBook-Pro");
    expect(
      options[1]?.querySelector('[data-mention-joins-room="true"]'),
    ).toHaveTextContent("Joins room");

    // Search by local computer label ("This") filters to the local machine's Agent.
    fireEvent.change(editor, {
      target: { value: "@This", selectionStart: 5, selectionEnd: 5 },
    });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(
      screen
        .getByRole("option")
        .querySelector('[data-agent-host-tag="comp-local"]'),
    ).toHaveAttribute("data-computer-local", "true");
    fireEvent.click(screen.getByRole("option"));
    expect(editor).toHaveValue("@Codex (Mac-Mini) ");

    // Search by remote computer name ("MacBook") filters to the remote Agent.
    const secondDraft = "@Codex (Mac-Mini) and @MacBook";
    fireEvent.change(editor, {
      target: {
        value: secondDraft,
        selectionStart: secondDraft.length,
        selectionEnd: secondDraft.length,
      },
    });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(
      screen
        .getByRole("option")
        .querySelector('[data-agent-host-tag="comp-remote"]'),
    ).not.toBeNull();
    fireEvent.click(screen.getByRole("option"));
    expect(editor).toHaveValue("@Codex (Mac-Mini) and @Codex (MacBook-Pro) ");

    // Highlight layer resolves both distinct actor IDs without collapsing.
    const highlighted = Array.from(
      container.querySelectorAll('[data-reference-kind="actor"]'),
    ).map((node) => node.getAttribute("data-reference-id"));
    expect(highlighted).toEqual([LOCAL_CODEX.id, REMOTE_CODEX.id]);

    // Room membership change keeps admittable remote Agent intact in the draft.
    rerender(
      <MessageComposer
        admittableAgentIds={new Set([REMOTE_CODEX.id])}
        historyScope={scope}
        mentionComputerIdentities={mentionComputerIdentities}
        mentionOptions={[LOCAL_CODEX, REMOTE_CODEX]}
        onSend={onSend}
        roomMemberIds={new Set([LOCAL_CODEX.id, "actor-human-other"])}
      />,
    );
    expect(editor).toHaveValue("@Codex (Mac-Mini) and @Codex (MacBook-Pro) ");

    await act(async () => {
      fireEvent.keyDown(editor, { key: "Enter" });
    });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenLastCalledWith({
      body: "@Codex (Mac-Mini) and @Codex (MacBook-Pro)",
      files: [],
      mentions: [LOCAL_CODEX, REMOTE_CODEX],
      mentionTokens: {
        [LOCAL_CODEX.id]: "@Codex (Mac-Mini)",
        [REMOTE_CODEX.id]: "@Codex (MacBook-Pro)",
      },
    });

    // History recall restores both disambiguated mentions and their tokens.
    fireEvent.keyDown(editor, { key: "ArrowUp" });
    expect(editor).toHaveValue("@Codex (Mac-Mini) and @Codex (MacBook-Pro)");
    await act(async () => {
      fireEvent.keyDown(editor, { key: "Enter" });
    });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend).toHaveBeenLastCalledWith({
      body: "@Codex (Mac-Mini) and @Codex (MacBook-Pro)",
      files: [],
      mentions: [LOCAL_CODEX, REMOTE_CODEX],
      mentionTokens: {
        [LOCAL_CODEX.id]: "@Codex (Mac-Mini)",
        [REMOTE_CODEX.id]: "@Codex (MacBook-Pro)",
      },
    });
  });

  it("binds unscoped and explicit /skills with disambiguated multi-computer Agent mentions", async () => {
    const onSend = vi.fn();
    const mentionComputerIdentities = new Map([
      [
        LOCAL_CODEX.id,
        {
          computer: {
            computerId: "comp-local",
            displayName: "cdddeMac-Mini",
            isRemoteTeammate: false,
            isThisComputer: true,
            online: true,
            shortLabel: "Mac-Mini",
            tone: "local" as const,
          },
          runtimeType: "codex" as const,
        },
      ],
      [
        REMOTE_CODEX.id,
        {
          computer: {
            computerId: "comp-remote",
            displayName: "Alice-Studio",
            isRemoteTeammate: true,
            isThisComputer: false,
            online: true,
            ownerDisplayName: "Alice Wang",
            ownerLabel: "Alice",
            shortLabel: "Studio",
            tone: "lavender" as const,
          },
          runtimeType: "codex" as const,
        },
      ],
    ]);
    const skillOptions = [
      {
        agent: LOCAL_CODEX,
        description: "Run local checks",
        manifestVersion: "1.0.0",
        name: "local-check",
        skillId: "skill-local-check",
        source: "custom" as const,
      },
      {
        agent: REMOTE_CODEX,
        description: "Deploy on Alice Studio",
        manifestVersion: "1.0.0",
        name: "remote-deploy",
        skillId: "skill-remote-deploy",
        source: "custom" as const,
      },
    ];

    render(
      <MessageComposer
        mentionComputerIdentities={mentionComputerIdentities}
        mentionOptions={[LOCAL_CODEX, REMOTE_CODEX]}
        onSend={onSend}
        skillOptions={skillOptions}
      />,
    );

    const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
    // Unscoped `/remote` auto-prefixes the disambiguated remote Agent token.
    fireEvent.change(editor, {
      target: { value: "/remote", selectionStart: 7, selectionEnd: 7 },
    });
    const remoteSkillOption = await screen.findByRole("option", {
      name: /\/remote-deploy/i,
    });
    fireEvent.click(remoteSkillOption);
    expect(editor).toHaveValue("@Codex (Alice · Studio) /remote-deploy ");

    await act(async () => {
      fireEvent.keyDown(editor, { key: "Enter" });
    });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenLastCalledWith({
      body: "@Codex (Alice · Studio) /remote-deploy",
      files: [],
      mentions: [REMOTE_CODEX],
      mentionTokens: {
        [REMOTE_CODEX.id]: "@Codex (Alice · Studio)",
      },
      skillReferences: [
        {
          manifestVersion: "1.0.0",
          skillId: "skill-remote-deploy",
          target: REMOTE_CODEX.id,
          token: "/remote-deploy",
        },
      ],
    });
  });
});
