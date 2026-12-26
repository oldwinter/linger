import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";

import type { TeamHubNeedsYouDecisionItem } from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  collectVoiceElements,
  resetVoiceUiForTest,
  voiceRiskyTarget,
} from "../chat/voice-mode/voice-ui-bridge";
import {
  InboxDecisionCardRow,
  InboxHerdrTerminalRow,
  SnoozePresetBar,
} from "./action-center-items";
import {
  LiveCenterDecisionCard,
  LiveCenterDueTrackingRow,
} from "./live-center-rows";

const timestamp = "2026-12-12T12:00:00Z";

function decision(
  id: string,
  title: string,
  room: string,
  snoozed: boolean,
): TeamHubNeedsYouDecisionItem {
  return {
    card: {
      card_type: "personal_notice",
      decision_id: id,
      decision_owner: { display_name: "Owner", id: "owner", kind: "human" },
      intent: "decision_requested",
      kind: "runtime_permission",
      requester: { display_name: "Agent", id: "agent", kind: "agent" },
      status: "pending",
      title,
      version: 1,
    },
    created_at: timestamp,
    decision_id: id,
    message_id: `message-${id}`,
    room_id: room,
    room_kind: "room",
    room_member_decision_allowed: false,
    room_name: room,
    snoozed,
  };
}

it.each([
  ["en", false],
  ["en", true],
  ["zh-CN", false],
  ["zh-CN", true],
] as const)(
  "names each row action in %s (snoozed=%s)",
  async (language, snoozed) => {
    const labels =
      language === "en"
        ? { snooze: "Snooze", unsnooze: "Unsnooze" }
        : zhCN.actionCenter;
    const action = snoozed ? labels.unsnooze : labels.snooze;
    const props = {
      onNavigate: vi.fn(),
      onSnooze: vi.fn(),
      onUnsnooze: vi.fn(),
      tenantId: "tenant",
    };
    try {
      await setLanguage(language);
      render(
        <MemoryRouter>
          {["Web", "Desktop"].map((room) => (
            <LiveCenterDecisionCard
              {...props}
              decision={decision(room, "Build", room, snoozed)}
              key={room}
              locale={language}
              onInspect={vi.fn()}
              roomsById={new Map()}
            />
          ))}
          {["Review changes", "Confirm delivery"].map((content) => (
            <LiveCenterDueTrackingRow
              {...props}
              item={{
                content,
                created_at: timestamp,
                due_at: timestamp,
                id: content,
                kind: "todo",
                overdue: false,
                snoozed,
                source_ref: "",
                updated_at: timestamp,
              }}
              key={content}
              locale={language}
            />
          ))}
          <InboxDecisionCardRow
            {...props}
            item={decision("first", "Publish", "Ops", snoozed)}
          />
          <InboxDecisionCardRow
            {...props}
            item={decision("second", "  ", "Design", snoozed)}
          />
          <InboxHerdrTerminalRow
            {...props}
            item={{
              address: "terminal-1",
              computer_id: "computer",
              computer_name: "Workstation",
              computer_online: true,
              id: "computer/terminal-1",
              name: "Preview",
              snoozed,
              status_ms: 0,
              turn: 1,
              updated_at: timestamp,
            }}
            onReply={vi.fn()}
          />
        </MemoryRouter>,
      );
      const targets = [
        "Build · Web",
        "Build · Desktop",
        "Review changes",
        "Confirm delivery",
        "Publish · Ops",
        "Design",
        "Preview",
      ];
      const rows = screen.getAllByRole("listitem");
      expect(rows).toHaveLength(targets.length);
      targets.forEach((target, index) => {
        const name = `${action} ${target}`;
        const button = screen.getByRole("button", { name });
        expect(rows[index]).toContainElement(button);
        expect(button).toHaveAttribute("aria-label", name);
        expect(button.textContent).toBe(action);
      });
    } finally {
      await setLanguage("en");
    }
  },
);

it.each(["en", "zh-CN"] as const)(
  "offers the snooze menu even when the target describes sending a draft (%s)",
  async (language) => {
    try {
      await setLanguage(language);
      const target = "Send draft";
      const action = language === "en" ? "Snooze" : zhCN.actionCenter.snooze;
      const name = `${action} ${target}`;
      const onSnooze = vi.fn();
      render(<SnoozePresetBar onSnooze={onSnooze} targetLabel={target} />);
      const trigger = screen.getByRole("button", { name });
      trigger.getBoundingClientRect = () => new DOMRect(10, 10, 100, 30);
      expect(collectVoiceElements().map((item) => item.name)).toEqual([name]);
      expect(voiceRiskyTarget(trigger, name)).toBe(false);
      fireEvent.click(trigger);
      const first = screen.getAllByRole("button")[0]!;
      expect(first).toHaveFocus();
      expect(first).toHaveAttribute("data-voice-risk", "confirm");
      fireEvent.keyDown(first, { key: "Escape" });
      expect(screen.getByRole("button", { name })).toHaveFocus();
      expect(onSnooze).not.toHaveBeenCalled();
    } finally {
      resetVoiceUiForTest();
      await setLanguage("en");
    }
  },
);

it("keeps the standalone snooze name and preset actions", () => {
  const onSnooze = vi.fn();
  render(<SnoozePresetBar onSnooze={onSnooze} />);
  fireEvent.click(screen.getByRole("button", { name: "Snooze" }));
  const group = within(screen.getByRole("group", { name: "Snooze" }));
  expect(
    group.getByRole("button", { name: "Snooze until 1 hour" }),
  ).toHaveFocus();
  fireEvent.click(group.getByRole("button", { name: "Snooze until Tomorrow" }));
  expect(onSnooze).toHaveBeenCalledWith("tomorrow");
});
