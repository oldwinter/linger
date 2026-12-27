import { Shield01Icon } from "@hugeicons/core-free-icons";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isRovingKeyEventIgnored,
  resolveNextRovingIndex,
  resolveRovingTabStopIndex,
} from "@/components/ui/roving-focus";
import { WikiLintStrip } from "@/components/wiki-lint-strip";
import { ActionHomeCard } from "@/features/action-home/action-home-card";
import type { ActionHomeItem } from "@/features/action-home/types";
import { CompanionSegmentedTabs } from "@/features/companion/companion-ui";
import { TraceInspectorView } from "@/features/developer-mode/trace/trace-inspector-view";
import type { RunTraceView } from "@/features/developer-mode/trace/trace-types";
import { RunningTerminalsPreview } from "@/features/herdr-core/running-terminals-preview";
import type { HerdrCoreTerminal } from "@/features/herdr-core/types";
import { LivePanelSpecView } from "@/features/pinned-widgets/live-panel-card";
import { LivePanelShareDialog } from "@/features/pinned-widgets/live-panel-share-dialog";
import type { PinnedWidget } from "@/features/pinned-widgets/pinned-widgets-api";
import { RemoteConnectPage } from "@/features/remote-relay/remote-connect-page";
import { PinnedMessageLinkCopy } from "@/features/rooms/chat/message-pins/pinned-message-link-copy";
import { QueuedMessagesBar } from "@/features/rooms/chat/queued-messages-bar";
import {
  RecapActionRow,
  RecapCardShell,
} from "@/features/rooms/chat/recap-card-shell";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { ApiDocsDrawer } from "@/features/unified-gateway/api-docs-drawer";
import { MeetingCoachSidebar } from "@/features/voice-companion/meeting-coach-sidebar";
import { VoiceCloneStudio } from "@/features/voice-companion/voice-clone-studio";
import { WikiProposalsPanel } from "@/features/wiki/wiki-proposals-panel";
import { compactAriaTarget } from "@/lib/aria-target";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

afterEach(() => {
  cleanup();
  window.localStorage?.clear();
  vi.restoreAllMocks();
});

describe("UX Wave 8A — Accessibility & Keyboard Wave 2", () => {
  describe("Group 1: Recap checkboxes and card controls", () => {
    it("gives every Recap checkbox, follow-up button, and toggle chevron a target-scoped accessible name with clean blank fallback", () => {
      const onToggleOne = vi.fn();
      const onToggleTwo = vi.fn();
      const onToggleBlank = vi.fn();
      const onFollowUpOne = vi.fn();
      const onFollowUpTwo = vi.fn();

      render(
        <RecapCardShell
          collapseLabel="Collapse"
          dismissLabel="Dismiss"
          dismissTestId="recap-dismiss"
          expandLabel="Expand"
          expanded
          icon={Shield01Icon}
          onDismiss={vi.fn()}
          onToggleExpanded={vi.fn()}
          regionLabel="Meeting recap"
          subtitle="2 actions"
          testId="recap-card"
          title="Weekly Sync"
          toggleTestId="recap-toggle"
        >
          <ul>
            <RecapActionRow
              checked={false}
              followUpLabel="Follow up"
              followUpTestId="follow-1"
              onFollowUp={onFollowUpOne}
              onToggle={onToggleOne}
              text="Send Q3 budget"
            />
            <RecapActionRow
              checked
              followUpLabel="Follow up"
              followUpTestId="follow-2"
              onFollowUp={onFollowUpTwo}
              onToggle={onToggleTwo}
              text="Book flights"
            />
            <RecapActionRow
              checked={false}
              followUpLabel="Follow up"
              followUpTestId="follow-blank"
              onFollowUp={vi.fn()}
              onToggle={onToggleBlank}
              text="   "
            />
          </ul>
        </RecapCardShell>,
      );

      expect(
        screen.getByRole("button", { name: "Collapse: Weekly Sync" }),
      ).toHaveAttribute("aria-expanded", "true");

      const cbOne = screen.getByRole("checkbox", {
        name: "Mark recap item done: Send Q3 budget",
      });
      const cbTwo = screen.getByRole("checkbox", {
        name: "Mark recap item not done: Book flights",
      });
      const cbBlank = screen.getByRole("checkbox", {
        name: "Mark recap item done",
      });
      expect(cbOne).not.toBeChecked();
      expect(cbTwo).toBeChecked();
      expect(cbBlank.getAttribute("aria-label")).toBe("Mark recap item done");

      fireEvent.click(cbOne);
      expect(onToggleOne).toHaveBeenCalledTimes(1);

      const followOne = screen.getByRole("button", {
        name: "Follow up: Send Q3 budget",
      });
      const followTwo = screen.getByRole("button", {
        name: "Follow up: Book flights",
      });
      expect(followOne.textContent).toContain("Follow up");
      expect(followTwo.textContent).toContain("Follow up");
      expect(
        screen.getByTestId("follow-blank").getAttribute("aria-label"),
      ).toBeNull();
    });
  });

  describe("Group 2: Custom role=tablist and role=radiogroup roving keyboard navigation", () => {
    it("resolves roving tab stop and skips disabled items cleanly in helper utilities", () => {
      const items = [
        { id: "a", disabled: true },
        { id: "b", disabled: false },
        { id: "c", disabled: true },
        { id: "d", disabled: false },
      ];
      expect(resolveRovingTabStopIndex(items, 0, (item) => item.disabled)).toBe(
        1,
      );
      expect(
        resolveNextRovingIndex(items, 1, "ArrowRight", (item) => item.disabled),
      ).toBe(3);
      expect(
        resolveNextRovingIndex(items, 3, "ArrowRight", (item) => item.disabled),
      ).toBe(1);
      expect(
        resolveNextRovingIndex(items, 1, "ArrowLeft", (item) => item.disabled),
      ).toBe(3);
      expect(
        resolveNextRovingIndex(items, 3, "Home", (item) => item.disabled),
      ).toBe(1);
      expect(
        resolveNextRovingIndex(items, 1, "End", (item) => item.disabled),
      ).toBe(3);
      expect(resolveNextRovingIndex([], 0, "ArrowRight")).toBeNull();

      // Out-of-bounds, negative, and non-finite indices normalize safely.
      expect(resolveNextRovingIndex(items, -5, "ArrowRight")).toBe(0);
      expect(resolveNextRovingIndex(items, -5, "ArrowLeft")).toBe(2);
      expect(resolveNextRovingIndex(items, 10, "ArrowRight")).toBe(3);
      expect(resolveNextRovingIndex(items, Number.NaN, "ArrowRight")).toBe(1);
      expect(
        resolveNextRovingIndex(items, Number.POSITIVE_INFINITY, "ArrowLeft"),
      ).toBe(3);

      // All-disabled lists terminate cleanly without looping.
      const allDisabled = [
        { id: "x", disabled: true },
        { id: "y", disabled: true },
      ];
      expect(
        resolveRovingTabStopIndex(allDisabled, 0, (item) => item.disabled),
      ).toBe(-1);
      expect(
        resolveNextRovingIndex(
          allDisabled,
          0,
          "ArrowRight",
          (item) => item.disabled,
        ),
      ).toBeNull();
      expect(
        resolveNextRovingIndex(
          allDisabled,
          0,
          "ArrowLeft",
          (item) => item.disabled,
        ),
      ).toBeNull();
      expect(
        resolveNextRovingIndex(allDisabled, 0, "Home", (item) => item.disabled),
      ).toBeNull();
      expect(
        resolveNextRovingIndex(allDisabled, 0, "End", (item) => item.disabled),
      ).toBeNull();

      // Modifier keys, IME composition, and defaultPrevented events are ignored.
      expect(isRovingKeyEventIgnored({})).toBe(false);
      expect(isRovingKeyEventIgnored({ metaKey: true })).toBe(true);
      expect(isRovingKeyEventIgnored({ altKey: true })).toBe(true);
      expect(isRovingKeyEventIgnored({ ctrlKey: true })).toBe(true);
      expect(isRovingKeyEventIgnored({ defaultPrevented: true })).toBe(true);
      expect(isRovingKeyEventIgnored({ isComposing: true })).toBe(true);
      expect(isRovingKeyEventIgnored({ keyCode: 229 })).toBe(true);
      expect(
        isRovingKeyEventIgnored({ nativeEvent: { isComposing: true } }),
      ).toBe(true);
      expect(isRovingKeyEventIgnored({ nativeEvent: { keyCode: 229 } })).toBe(
        true,
      );
    });

    it("does not hijack modified OS/browser shortcuts, IME events, defaultPrevented events, or all-disabled lists", () => {
      const onChange = vi.fn();
      render(
        <CompanionSegmentedTabs
          ariaLabel="Guarded modes"
          items={[
            { id: "sync", label: "Sync" },
            { id: "garden", label: "Garden" },
          ]}
          onChange={onChange}
          value="sync"
        />,
      );

      const tablist = screen.getByRole("tablist", { name: "Guarded modes" });
      const tabs = within(tablist).getAllByRole("tab");
      tabs[0]!.focus();

      const blockedEvents = [
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "ArrowRight",
          metaKey: true,
        }),
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "ArrowLeft",
          altKey: true,
        }),
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "ArrowRight",
          ctrlKey: true,
        }),
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          isComposing: true,
          key: "ArrowRight",
        }),
      ];

      const ime229 = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "ArrowRight",
      });
      Object.defineProperty(ime229, "keyCode", { value: 229 });
      blockedEvents.push(ime229);

      for (const ev of blockedEvents) {
        fireEvent(tabs[0]!, ev);
        expect(ev.defaultPrevented).toBe(false);
      }

      const prePrevented = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "ArrowRight",
      });
      prePrevented.preventDefault();
      fireEvent(tabs[0]!, prePrevented);

      expect(onChange).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(tabs[0]);

      cleanup();

      const onAllDisabledChange = vi.fn();
      render(
        <CompanionSegmentedTabs
          ariaLabel="Disabled modes"
          items={[
            { id: "a", label: "A", disabled: true },
            { id: "b", label: "B", disabled: true },
          ]}
          onChange={onAllDisabledChange}
          value="a"
        />,
      );
      const disabledTabs = within(
        screen.getByRole("tablist", { name: "Disabled modes" }),
      ).getAllByRole("tab");
      expect(disabledTabs[0]).toHaveAttribute("tabindex", "-1");
      expect(disabledTabs[1]).toHaveAttribute("tabindex", "-1");
      const disabledArrow = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "ArrowRight",
      });
      fireEvent(disabledTabs[0]!, disabledArrow);
      expect(disabledArrow.defaultPrevented).toBe(false);
      expect(onAllDisabledChange).not.toHaveBeenCalled();
    });

    it("implements roving tabIndex, Arrow/Home/End, and disabled skipping on CompanionSegmentedTabs", () => {
      function Harness() {
        const [tab, setTab] = useState<"sync" | "locked" | "garden">("sync");
        return (
          <CompanionSegmentedTabs
            ariaLabel="Companion modes"
            items={[
              { id: "sync", label: "Sync" },
              { id: "locked", label: "Locked", disabled: true },
              { id: "garden", label: "Garden" },
            ]}
            onChange={setTab}
            value={tab}
          />
        );
      }

      render(<Harness />);
      const tablist = screen.getByRole("tablist", { name: "Companion modes" });
      const tabs = within(tablist).getAllByRole("tab");
      expect(tabs[0]).toHaveAttribute("tabindex", "0");
      expect(tabs[1]).toHaveAttribute("tabindex", "-1");
      expect(tabs[2]).toHaveAttribute("tabindex", "-1");

      tabs[0]!.focus();
      fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
      expect(document.activeElement).toBe(tabs[2]);
      expect(tabs[2]).toHaveAttribute("aria-selected", "true");
      expect(tabs[2]).toHaveAttribute("tabindex", "0");
      expect(tabs[0]).toHaveAttribute("tabindex", "-1");

      fireEvent.keyDown(tabs[2]!, { key: "Home" });
      expect(document.activeElement).toBe(tabs[0]);
      expect(tabs[0]).toHaveAttribute("aria-selected", "true");

      fireEvent.keyDown(tabs[0]!, { key: "End" });
      expect(document.activeElement).toBe(tabs[2]);
      expect(tabs[2]).toHaveAttribute("aria-selected", "true");
    });

    it("implements roving tabIndex and Arrow/Home/End on Gateway ApiDocsDrawer tablist", () => {
      render(
        <ApiDocsDrawer
          defaultModelId="demo/model"
          onClose={vi.fn()}
          onFetchSecret={vi.fn(async () => null)}
          open
          status={{
            daemonReachable: true,
            running: true,
            enabled: true,
            port: 4123,
            baseUrl: "http://127.0.0.1:4123",
            endpoints: {
              base: "http://127.0.0.1:4123",
              openaiChat: "http://127.0.0.1:4123/v1/chat/completions",
              openaiResponses: "http://127.0.0.1:4123/v1/responses",
              anthropicMessages: "http://127.0.0.1:4123/v1/messages",
              models: "http://127.0.0.1:4123/v1/models",
            },
            lanEnabled: false,
            lanEffective: false,
            lanAddresses: [],
            lanBaseUrls: [],
            airgapEnabled: false,
            airgapLanSuspended: false,
            allowUnauthenticatedLocalhost: false,
            authRequiredEffective: true,
            autoLoadIdle: false,
            idleUnloadTtlSec: 300,
            activeRequests: 0,
            hasApiKey: true,
            maskedApiKey: "lg_****1234",
            modelCount: 1,
            exposedModelCount: 1,
            loadedModelCount: 1,
            modelExposure: {},
          }}
        />,
      );

      const tablist = screen.getByRole("tablist");
      const tabs = within(tablist).getAllByRole("tab");
      expect(tabs.length).toBeGreaterThanOrEqual(3);
      expect(tabs.filter((el) => el.tabIndex === 0)).toHaveLength(1);

      tabs[0]!.focus();
      fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
      expect(document.activeElement).toBe(tabs[1]);
      expect(tabs[1]).toHaveAttribute("aria-selected", "true");

      fireEvent.keyDown(tabs[1]!, { key: "End" });
      const lastTab = tabs[tabs.length - 1]!;
      expect(document.activeElement).toBe(lastTab);
      expect(lastTab).toHaveAttribute("aria-selected", "true");

      fireEvent.keyDown(lastTab, { key: "Home" });
      expect(document.activeElement).toBe(tabs[0]);
      expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    });

    it("implements roving tabIndex and Arrow/Home/End on DevMode TraceInspectorView detail tablist", () => {
      const trace: RunTraceView = {
        traceId: "trace-1",
        roomId: "room-1",
        agentName: "Nova",
        status: "completed",
        startedAtMs: 1000,
        endedAtMs: 1500,
        totalDurationMs: 500,
        totals: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          reasoning: 0,
          requestCount: 1,
          toolCount: 0,
          toolErrorCount: 0,
        },
        instructionsStatus: "available",
        rootSpan: {
          id: "span-1",
          parentId: null,
          name: "Model turn",
          kind: "model_request",
          status: "ok",
          startedAtMs: 1000,
          endedAtMs: 1500,
          durationMs: 500,
          inputPreview: { prompt: "hello" },
          outputPreview: { text: "world" },
          redactedFields: [],
          truncated: false,
          children: [],
        },
      };

      render(<TraceInspectorView trace={trace} />);
      const tablist = screen.getByRole("tablist");
      const tabs = within(tablist).getAllByRole("tab");
      expect(tabs.length).toBeGreaterThanOrEqual(4);
      expect(tabs.filter((el) => el.tabIndex === 0)).toHaveLength(1);

      tabs[0]!.focus();
      fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
      expect(document.activeElement).toBe(tabs[1]);
      expect(tabs[1]).toHaveAttribute("aria-selected", "true");

      fireEvent.keyDown(tabs[1]!, { key: "End" });
      const lastTab = tabs[tabs.length - 1]!;
      expect(document.activeElement).toBe(lastTab);
      expect(lastTab).toHaveAttribute("aria-selected", "true");
    });

    it("implements roving tabIndex and ArrowLeft/ArrowRight/ArrowUp/ArrowDown/Home/End on RemoteConnectPage radiogroup", () => {
      render(
        <MemoryRouter initialEntries={["/remote"]}>
          <RemoteConnectPage />
        </MemoryRouter>,
      );

      const radiogroup = screen.getByRole("radiogroup");
      const radios = within(radiogroup).getAllByRole("radio");
      expect(radios).toHaveLength(5);
      expect(radios[0]).toHaveAttribute("tabindex", "0");
      expect(radios[1]).toHaveAttribute("tabindex", "-1");
      expect(radios[2]).toHaveAttribute("tabindex", "-1");
      expect(radios[3]).toHaveAttribute("tabindex", "-1");
      expect(radios[4]).toHaveAttribute("tabindex", "-1");

      radios[0]!.focus();
      fireEvent.keyDown(radios[0]!, { key: "ArrowDown" });
      expect(document.activeElement).toBe(radios[1]);
      expect(radios[1]).toHaveAttribute("aria-checked", "true");
      expect(radios[1]).toHaveAttribute("tabindex", "0");

      fireEvent.keyDown(radios[1]!, { key: "ArrowRight" });
      expect(document.activeElement).toBe(radios[2]);
      expect(radios[2]).toHaveAttribute("aria-checked", "true");

      fireEvent.keyDown(radios[2]!, { key: "ArrowUp" });
      expect(document.activeElement).toBe(radios[1]);
      expect(radios[1]).toHaveAttribute("aria-checked", "true");

      fireEvent.keyDown(radios[1]!, { key: "End" });
      expect(document.activeElement).toBe(radios[4]);
      expect(radios[4]).toHaveAttribute("aria-checked", "true");

      fireEvent.keyDown(radios[4]!, { key: "Home" });
      expect(document.activeElement).toBe(radios[0]);
      expect(radios[0]).toHaveAttribute("aria-checked", "true");
    });

    it("implements roving tabIndex and Arrow/Home/End on LivePanelSpecView tablist", () => {
      render(
        <LivePanelSpecView
          spec={{
            version: 1,
            template_kind: "daily_todo",
            blocks: [
              {
                id: "b1",
                kind: "markdown_note",
                title: "Work note",
                tab_key: "work",
              },
              {
                id: "b2",
                kind: "markdown_note",
                title: "Home note",
                tab_key: "home",
              },
            ],
          }}
        />,
      );

      const tablist = screen.getByRole("tablist");
      const tabs = within(tablist).getAllByRole("tab");
      expect(tabs).toHaveLength(3);
      expect(tabs[0]).toHaveAttribute("tabindex", "0");
      expect(tabs[1]).toHaveAttribute("tabindex", "-1");

      tabs[0]!.focus();
      fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
      expect(document.activeElement).toBe(tabs[1]);
      expect(tabs[1]).toHaveAttribute("aria-selected", "true");
      expect(tabs[1]).toHaveAttribute("tabindex", "0");
    });
  });

  describe("Group 3: Target-scoped aria-label on repeated row and card actions", () => {
    it("truncates targets safely across emoji, ZWJ graphemes, lone surrogates, and boundary limits", () => {
      expect(compactAriaTarget("   ")).toBe("");
      expect(compactAriaTarget("  Hello   world  ")).toBe("Hello world");

      // Non-positive and NaN bounds return empty string.
      expect(compactAriaTarget("Hello world", Number.NaN)).toBe("");
      expect(compactAriaTarget("Hello world", 0)).toBe("");
      expect(compactAriaTarget("Hello world", -5)).toBe("");

      // maxLength = 1 never exceeds a 1-grapheme budget (never "H…").
      expect(compactAriaTarget("Hello world", 1)).toBe("H");
      expect(compactAriaTarget("👨‍👩‍👧‍👦 family", 1)).toBe("👨‍👩‍👧‍👦");

      // ZWJ family emoji cluster is never split mid-sequence.
      const zwj3 = compactAriaTarget("👨‍👩‍👧‍👦 family", 3);
      expect(zwj3).toBe("👨‍👩‍👧‍👦\u2026");
      expect(zwj3.endsWith("\u200d\u2026")).toBe(false);
      expect(compactAriaTarget("👨‍👩‍👧‍👦 family", 4)).toBe("👨‍👩‍👧‍👦 f\u2026");

      // Lone UTF-16 surrogates are cleanly stripped.
      expect(compactAriaTarget("\uD800")).toBe("");
      expect(compactAriaTarget("\uDC00")).toBe("");
      expect(compactAriaTarget("Hello \uD800 world \uDC00")).toBe(
        "Hello world",
      );
      expect(compactAriaTarget("Alpha\uD800Beta", 6)).toBe("Alpha\u2026");

      const emojis = "🎉".repeat(90);
      const compact = compactAriaTarget(emojis, 10);
      expect(Array.from(compact)).toHaveLength(10);
      expect(compact.endsWith("\u2026")).toBe(true);
    });

    it("scopes repeated ActionHomeCard actions per item while preserving short text and voice-risk markers", () => {
      const makeItem = (id: string, fact: string): ActionHomeItem => ({
        id,
        source: "needs_you",
        category: "approval",
        fact,
        verb_kind: "approve",
        can_mute: true,
        mute_key: `mute-${id}`,
        priority: "high",
        overdue: false,
        created_at: "2026-12-26T00:00:00Z",
      });

      render(
        <>
          <ActionHomeCard
            item={makeItem("i1", "Deploy billing worker")}
            onExecuteVerb={vi.fn()}
            onIgnoreOnce={vi.fn()}
            onMuteSimilar={vi.fn()}
          />
          <ActionHomeCard
            item={makeItem("i2", "Rotate staging token")}
            onExecuteVerb={vi.fn()}
            onIgnoreOnce={vi.fn()}
            onMuteSimilar={vi.fn()}
          />
        </>,
      );

      const ignoreOne = screen.getByRole("button", {
        name: "Ignore once: Deploy billing worker",
      });
      const ignoreTwo = screen.getByRole("button", {
        name: "Ignore once: Rotate staging token",
      });
      expect(ignoreOne).toHaveAttribute("data-voice-risk", "never");
      expect(ignoreTwo).toHaveAttribute("data-voice-risk", "never");
      expect(ignoreOne.textContent).toBe("Ignore once");

      const muteOne = screen.getByRole("button", {
        name: "Mute similar items to Deploy billing worker",
      });
      expect(muteOne).toHaveAttribute("data-voice-risk", "never");
      expect(
        screen.getByRole("button", {
          name: "Mute similar items to Rotate staging token",
        }),
      ).toBeVisible();
    });

    it("scopes repeated WikiLintStrip Request fix and Dismiss buttons per warning", () => {
      render(
        <WikiLintStrip
          sources={{}}
          warnings={[
            {
              id: "w1",
              severity: "high",
              claim: "Release ships Friday",
              concern: "Source says Tuesday",
              sourceRef: "notes.md:10",
              checkedBy: "auditor-1",
            },
            {
              id: "w2",
              severity: "medium",
              claim: "Budget is 10k",
              concern: "Source says 12k",
              sourceRef: "budget.md:4",
              checkedBy: "auditor-1",
            },
          ]}
        />,
      );

      expect(
        screen.getByRole("button", {
          name: "Request fix for Release ships Friday",
        }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", {
          name: "Request fix for Budget is 10k",
        }),
      ).toBeVisible();
      const dismissOne = screen.getByRole("button", {
        name: "Dismiss warning: Release ships Friday",
      });
      expect(dismissOne).toHaveAttribute("data-voice-close", "");
      expect(
        screen.getByRole("button", {
          name: "Dismiss warning: Budget is 10k",
        }),
      ).toHaveAttribute("data-voice-close", "");
    });

    it("scopes QueuedMessagesBar, PinnedMessageLinkCopy, RunningTerminalsPreview, VoiceCloneStudio, and MeetingCoachSidebar repeated controls", () => {
      render(
        <>
          <QueuedMessagesBar
            actionError="Could not steer"
            canManageAll
            items={[
              {
                message_id: "m1",
                room_id: "r1",
                author: {
                  id: "u1",
                  tenant_id: "t1",
                  kind: "human",
                  display_name: "Alex",
                },
                target_agents: [],
                run_ids: [],
                raw_message: "Summarize logs",
                can_steer: true,
                created_at: "2026-12-26T00:00:00Z",
              },
              {
                message_id: "m2",
                room_id: "r1",
                author: {
                  id: "u1",
                  tenant_id: "t1",
                  kind: "human",
                  display_name: "Alex",
                },
                target_agents: [],
                run_ids: [],
                raw_message: "Run smoke checks",
                can_steer: true,
                created_at: "2026-12-26T00:01:00Z",
              },
            ]}
            onCancel={vi.fn()}
            onDismissError={vi.fn()}
            onSteer={vi.fn()}
          />
          <PinnedMessageLinkCopy
            message={{
              id: "p1",
              room_id: "r1",
              raw_message: "Deploy checklist",
            }}
            tenantId="t1"
          />
          <PinnedMessageLinkCopy
            message={{ id: "p2", room_id: "r1", raw_message: "   " }}
            tenantId="t1"
          />
          <RunningTerminalsPreview
            attachLabel="Attach"
            onAttach={vi.fn()}
            onViewAll={vi.fn()}
            terminals={[
              {
                address: "local:t1",
                name: "build-web",
                state: "live",
              } as HerdrCoreTerminal,
              {
                address: "local:t2",
                name: "test-api",
                state: "live",
              } as HerdrCoreTerminal,
            ]}
          />
          <VoiceCloneStudio
            assignments={{
              another_me: null,
              podcast_host: null,
              co_host: null,
            }}
            onAssignRole={vi.fn()}
            onDeleteVoice={vi.fn()}
            onRegisterVoice={vi.fn()}
            profiles={[
              {
                id: "v1",
                name: "Studio Host",
                role: "podcast_host",
                referenceAudioPath: "/tmp/v1.wav",
                durationSec: 12,
                sampleRateHz: 24000,
                qualityScore: 90,
                createdAt: "2026-12-26T00:00:00Z",
              },
              {
                id: "v2",
                name: "   ",
                role: "co_host",
                referenceAudioPath: "/tmp/v2.wav",
                durationSec: 10,
                sampleRateHz: 24000,
                qualityScore: 80,
                createdAt: "2026-12-26T00:00:00Z",
              },
            ]}
          />
          <MeetingCoachSidebar
            onTogglePinCard={vi.fn()}
            onToggleQuietMode={vi.fn()}
            state={{
              privacy: {
                localOnly: true,
                cloudUploadBlocked: true,
                asrEndpointHost: "127.0.0.1",
                llmEndpointHost: null,
              },
              quietMode: false,
              pinnedCardIds: [],
              windowChunkCount: 1,
              cards: [
                {
                  id: "c1",
                  category: "key_figure",
                  title: "ARR growth",
                  summary: "Up 24%",
                  speaker: "Alex",
                  sourceExcerpt: "ARR grew 24%",
                  dedupeKey: "dk-1",
                  confidence: 0.9,
                  origin: "deterministic",
                  createdAtMs: 1000,
                  pinned: false,
                },
                {
                  id: "c2",
                  category: "key_figure",
                  title: "   ",
                  summary: "Blank title fallback",
                  speaker: "Sam",
                  sourceExcerpt: "Excerpt",
                  dedupeKey: "dk-2",
                  confidence: 0.9,
                  origin: "deterministic",
                  createdAtMs: 2000,
                  pinned: false,
                },
              ],
            }}
          />
        </>,
      );

      const steerOne = screen.getByRole("button", {
        name: "Send queued message now: Summarize logs",
      });
      expect(steerOne).toHaveAttribute("data-voice-risk", "never");
      expect(
        screen.getByRole("button", {
          name: "Send queued message now: Run smoke checks",
        }),
      ).toHaveAttribute("data-voice-risk", "never");
      expect(
        screen.getByRole("button", { name: "Dismiss queue error" }),
      ).toHaveAttribute("data-voice-close", "");

      expect(
        screen.getByRole("button", {
          name: "Copy link to pinned message: Deploy checklist",
        }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Copy link to this message" }),
      ).toBeVisible();

      expect(
        screen.getByRole("button", { name: "Attach build-web" }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Attach test-api" }),
      ).toBeVisible();

      expect(
        screen.getByRole("button", { name: "Delete Studio Host" }),
      ).toHaveAttribute("data-voice-risk", "never");
      expect(screen.getByRole("button", { name: "Delete" })).toHaveAttribute(
        "data-voice-risk",
        "never",
      );

      expect(
        screen.getByRole("button", { name: "Pin ARR growth to notes" }),
      ).toHaveAttribute("data-voice-risk", "never");
      expect(
        screen.getByRole("button", { name: "Pin to notes" }),
      ).toHaveAttribute("data-voice-risk", "never");
    });

    it("scopes WikiProposalsPanel and LivePanelShareDialog repeated controls per row", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/proposals",
        () => ({
          items: [
            {
              id: "prop-1",
              kind: "update_page",
              status: "pending",
              page_key: "roadmap",
              title: "Update Q3 milestones",
              content: "Add Wave 8A",
              created_at: "2026-12-26T00:00:00Z",
              source_refs: [],
            },
            {
              id: "prop-2",
              kind: "new_page",
              status: "pending",
              page_key: "runbook",
              title: "Add failover guide",
              content: "Document failover",
              created_at: "2026-12-26T00:01:00Z",
              source_refs: [],
            },
          ],
          counts: { pending: 2, accepted: 0, rejected: 0 },
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
        () => ({
          items: [
            {
              id: "s1",
              title: "Ops Dashboard",
              allow_team_live_refresh: true,
              created_at: "2026-12-26T00:00:00Z",
              share_token: "tok-1",
            },
            {
              id: "s2",
              title: "Weekly Metrics",
              allow_team_live_refresh: false,
              created_at: "2026-12-26T00:01:00Z",
              share_token: "tok-2",
            },
          ],
        }),
      );

      const widget: PinnedWidget = {
        id: "w1",
        tenant_id: "t1",
        owner_actor_id: "u1",
        title: "Ops Dashboard",
        html_fragment: "",
        summary_json: {},
        source_room_id: "r1",
        source_message_id: "m1",
        size_preset: "compact",
        desktop_pinned: false,
        created_at: "2026-12-26T00:00:00Z",
        updated_at: "2026-12-26T00:00:00Z",
      };

      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <WikiProposalsPanel tenantId="t1" />
              <LivePanelShareDialog
                onClose={vi.fn()}
                open
                tenantId="t1"
                widget={widget}
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const acceptOne = await screen.findByRole("button", {
        name: "Accept proposal: Update Q3 milestones",
      });
      expect(acceptOne).toHaveAttribute("data-voice-risk", "confirm");
      expect(
        screen.getByRole("button", {
          name: "Reject proposal: Add failover guide",
        }),
      ).toHaveAttribute("data-voice-risk", "confirm");
      expect(
        screen.getByRole("button", {
          name: "Add decision note for Update Q3 milestones",
        }),
      ).toBeVisible();

      const revokeOne = await screen.findByRole("button", {
        name: "Revoke share link: Ops Dashboard",
      });
      expect(revokeOne).toHaveAttribute("data-voice-risk", "never");
      expect(
        screen.getByRole("button", {
          name: "Revoke share link: Weekly Metrics",
        }),
      ).toHaveAttribute("data-voice-risk", "never");
    });
  });
});
