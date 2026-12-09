import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { KeyboardEvent } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";

import { MidFlightSteerBar } from "./mid-flight-steer-bar";
import { useComposerKeyDown } from "./use-composer-keydown";

function makeRun(overrides: Partial<TeamHubRunStatus> = {}): TeamHubRunStatus {
  return {
    agent: { display_name: "Codex", id: "agent_codex", kind: "agent" },
    created_at: "2026-12-09T09:00:00Z",
    id: "run-status-1",
    replied: false,
    revision: 1,
    room_id: "room_group_1",
    run_id: "run-1",
    status: "active",
    updated_at: "2026-12-09T09:00:05Z",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe("MidFlightSteerBar", () => {
  it("renders strictly three preset steer chips and steers with @mention in Group Rooms", async () => {
    const onSendSteer = vi.fn().mockResolvedValue(undefined);
    render(
      <MidFlightSteerBar
        onSendSteer={onSendSteer}
        roomKind="room"
        run={makeRun()}
        tenantId="tenant_acme"
      />,
    );

    const chips = [
      screen.getByTestId("mid-flight-steer-chip-conclusion"),
      screen.getByTestId("mid-flight-steer-chip-shorter"),
      screen.getByTestId("mid-flight-steer-chip-pause-context"),
    ];
    expect(chips).toHaveLength(3);

    fireEvent.click(chips[0]!);

    await waitFor(() => {
      expect(onSendSteer).toHaveBeenCalledWith({
        body: "@Codex Lead with conclusion",
        deliveryMode: "steer",
        files: [],
        mentions: [
          {
            display_name: "Codex",
            id: "agent_codex",
            kind: "agent",
            tenant_id: "tenant_acme",
          },
        ],
      });
    });
    expect(
      await screen.findByTestId("mid-flight-steer-status"),
    ).toHaveTextContent("Steered");
  });

  it("omits redundant @mention in Direct Rooms", async () => {
    const onSendSteer = vi.fn().mockResolvedValue(undefined);
    render(
      <MidFlightSteerBar
        onSendSteer={onSendSteer}
        roomKind="direct"
        run={makeRun()}
        tenantId="tenant_acme"
      />,
    );

    fireEvent.click(screen.getByTestId("mid-flight-steer-chip-shorter"));

    await waitFor(() => {
      expect(onSendSteer).toHaveBeenCalledWith({
        body: "Keep it shorter",
        deliveryMode: "steer",
        files: [],
        mentions: [],
      });
    });
  });

  it("guards custom steer input against Chinese IME Enter with keyCode === 229", () => {
    const onSendSteer = vi.fn().mockResolvedValue(undefined);
    render(
      <MidFlightSteerBar
        onSendSteer={onSendSteer}
        roomKind="room"
        run={makeRun()}
        tenantId="tenant_acme"
      />,
    );

    fireEvent.click(screen.getByTestId("mid-flight-steer-custom-toggle"));
    const input = screen.getByTestId("mid-flight-steer-custom-input");
    fireEvent.change(input, { target: { value: "\u5148\u7ed9\u7ed3\u8bba" } });

    const prevented = !fireEvent.keyDown(input, {
      key: "Enter",
      keyCode: 229,
      which: 229,
    });
    expect(prevented).toBe(true);
    expect(onSendSteer).not.toHaveBeenCalled();
  });
});

describe("useComposerKeyDown Chinese IME dual-check", () => {
  it("never sends on Enter when keyCode === 229 even if isComposing is false", () => {
    const send = vi.fn();
    const { result } = renderHook(() =>
      useComposerKeyDown({
        draft: {
          isComposing: { current: false },
        } as Parameters<typeof useComposerKeyDown>[0]["draft"],
        history: {
          step: vi.fn().mockReturnValue(false),
        } as unknown as Parameters<typeof useComposerKeyDown>[0]["history"],
        insertion: {
          insertAtPickerItem: vi.fn(),
          insertSkill: vi.fn(),
        } as unknown as Parameters<typeof useComposerKeyDown>[0]["insertion"],
        picker: {
          activeMentionIndex: 0,
          activePickerLength: 0,
          applyMentionQuery: vi.fn(),
          atPickerItems: [],
          availableMentionTabs: [],
          matchingSkills: [],
          matchingSlashCommands: [],
          mentionQuery: null,
          mentionTab: "all",
          selectablePickerIndices: [],
          setMentionSelection: vi.fn(),
          setMentionTab: vi.fn(),
          setSkillQuery: vi.fn(),
          setSlashCommandQuery: vi.fn(),
          skillQuery: null,
          slashCommandQuery: null,
        } as unknown as Parameters<typeof useComposerKeyDown>[0]["picker"],
        quoteReply: {
          dismissQuoteReply: vi.fn(),
          stagedQuoteReply: null,
        } as unknown as Parameters<typeof useComposerKeyDown>[0]["quoteReply"],
        sending: {
          send,
        } as unknown as Parameters<typeof useComposerKeyDown>[0]["sending"],
      }),
    );

    const preventDefault = vi.fn();
    const event = {
      altKey: false,
      ctrlKey: false,
      currentTarget: { readOnly: false },
      key: "Enter",
      keyCode: 229,
      metaKey: false,
      nativeEvent: { isComposing: false, keyCode: 229 },
      preventDefault,
      shiftKey: false,
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent<HTMLTextAreaElement>;

    result.current.handleKeyDown(event);

    expect(send).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });
});
