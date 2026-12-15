import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentMemoryRevision,
  TeamHubAgentMemoryState,
  TeamHubAgentMemoryUpdateRequest,
} from "@/features/teamhub/teamhub-types";
import {
  formatLocale,
  resetLanguageForTest,
  setLanguage,
} from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { formatDateTime } from "@/lib/date-format";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { AgentMemoryPanel } from "./agent-memory-panel";

afterEach(() => {
  resetLanguageForTest();
});

function renderPanel(runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentMemoryPanel
          agentActorId="actor-codex"
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { runtime, queryClient };
}

describe("AgentMemoryPanel", () => {
  it("loads memory, previews diffs, saves edits, handles 409 conflicts, undoes revisions, and shows monthly journals", async () => {
    const runtime = createTestTeamHubRuntime();
    let currentState: TeamHubAgentMemoryState = {
      agent_actor_id: "actor-codex",
      revision: 2,
      summary: "Prefers concise reports",
      memory: "# Standing Facts\n- Prefers concise reports\n- Uses Go 1.24",
      updated_at: "2026-12-01T10:00:00Z",
      journal_months: [
        {
          month: "2026-12",
          entry_count: 1,
          markdown:
            "# Work Journal 2026-12\n\n- 2026-12-01 | [workitem_1] Ship P0-5 — Completed and verified",
        },
      ],
    };
    const revisions: TeamHubAgentMemoryRevision[] = [
      {
        id: "rev_2",
        revision: 2,
        source: "human_edit",
        actor_id: "actor-jenny",
        note: "Added Go version",
        before_summary: "Prefers concise reports",
        after_summary: "Prefers concise reports",
        before_memory: "# Standing Facts\n- Prefers concise reports",
        after_memory:
          "# Standing Facts\n- Prefers concise reports\n- Uses Go 1.24",
        added_lines: 1,
        removed_lines: 0,
        created_at: "2026-12-01T10:00:00Z",
      },
    ];

    let failWithConflict = false;
    const putSpy = vi.fn(({ body }: { body: unknown }) => {
      const req = body as TeamHubAgentMemoryUpdateRequest;
      if (failWithConflict) {
        return teamHubErrorResponse(
          409,
          "CONFLICT",
          "agent memory revision conflict",
        );
      }
      currentState = {
        ...currentState,
        revision: currentState.revision + 1,
        summary: req.summary ?? currentState.summary,
        memory: req.memory,
      };
      const entry: TeamHubAgentMemoryRevision = {
        id: `rev_${currentState.revision}`,
        revision: currentState.revision,
        source: "human_edit",
        actor_id: "actor-jenny",
        note: req.note ?? "",
        before_summary: "Prefers concise reports",
        after_summary: currentState.summary,
        before_memory:
          "# Standing Facts\n- Prefers concise reports\n- Uses Go 1.24",
        after_memory: req.memory,
        added_lines: 1,
        removed_lines: 0,
        created_at: "2026-12-02T10:00:00Z",
      };
      revisions.unshift(entry);
      return { state: currentState, revision_entry: entry };
    });

    const undoSpy = vi.fn(() => {
      currentState = {
        ...currentState,
        revision: currentState.revision + 1,
        memory:
          "# Standing Facts\n- Prefers concise reports\n- Keep newer line",
      };
      const entry: TeamHubAgentMemoryRevision = {
        id: `rev_${currentState.revision}`,
        revision: currentState.revision,
        source: "undo",
        actor_id: "actor-jenny",
        note: "Undo revision 2",
        before_summary: currentState.summary,
        after_summary: currentState.summary,
        before_memory:
          "# Standing Facts\n- Prefers concise reports\n- Uses Go 1.24\n- Keep newer line",
        after_memory: currentState.memory,
        restored_from_revision_id: "rev_2",
        added_lines: 0,
        removed_lines: 1,
        created_at: "2026-12-03T10:00:00Z",
      };
      revisions.unshift(entry);
      return {
        state: currentState,
        revision_entry: entry,
        skipped_conflicts: ["- Keep newer line"],
      };
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      () => currentState,
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      putSpy,
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory/history",
      () => ({ items: revisions, has_more: false }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory/undo",
      undoSpy,
    );

    renderPanel(runtime);

    const textarea = await screen.findByLabelText("Memory Markdown");
    expect(textarea).toHaveValue(
      "# Standing Facts\n- Prefers concise reports\n- Uses Go 1.24",
    );

    // Edit memory, toggle diff preview, and save.
    fireEvent.change(textarea, {
      target: {
        value:
          "# Standing Facts\n- Prefers concise reports\n- Uses Go 1.24\n- Keep newer line",
      },
    });
    fireEvent.change(screen.getByLabelText("Change note (optional)"), {
      target: { value: "Document new line" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview diff" }));
    expect(screen.getByText("+1 / -0")).toBeVisible();
    expect(screen.getByText(/\+ - Keep newer line/)).toBeVisible();

    // First attempt triggers 409 conflict.
    failWithConflict = true;
    fireEvent.click(screen.getByRole("button", { name: "Save memory" }));
    expect(
      await screen.findByText(/Memory was updated elsewhere/i),
    ).toBeVisible();

    // Next attempt succeeds.
    failWithConflict = false;
    fireEvent.click(screen.getByRole("button", { name: "Save memory" }));
    await waitFor(() => {
      expect(screen.getByText("Saved revision v3.")).toBeVisible();
    });
    expect(putSpy).toHaveBeenCalledTimes(2);

    // Open History (90d) tab, inspect diff, and click Undo on rev_2.
    fireEvent.click(screen.getByRole("tab", { name: "History (90d)" }));
    expect(await screen.findByText("Added Go version")).toBeVisible();
    const undoButtons = screen.getAllByRole("button", { name: "Undo" });
    fireEvent.click(undoButtons[1]!);
    await waitFor(() => {
      expect(undoSpy).toHaveBeenCalledOnce();
    });
    expect(await screen.findByText("Undid revision v2.")).toBeVisible();
    expect(screen.getByText("- Keep newer line")).toBeVisible();

    // Open Journal tab and verify deterministic monthly entry.
    fireEvent.click(screen.getByRole("tab", { name: "Journal" }));
    expect(await screen.findByText("journal/2026-12.md")).toBeVisible();
    expect(screen.getByText(/Ship P0-5/)).toBeVisible();
  });

  it("shows sponsor-only notice on 403", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      () =>
        teamHubErrorResponse(
          403,
          "FORBIDDEN",
          "only the agent sponsor may inspect or edit memory",
        ),
    );
    renderPanel(runtime);
    expect(
      await screen.findByText(
        "Only this Agent's sponsor can view or edit its persistent memory.",
      ),
    ).toBeVisible();
  });

  it("renders DiffPreview with semantic data-theme status tokens and formats revision timestamps with the active app locale", async () => {
    const createdAt = "2026-12-01T10:00:00Z";
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      () => ({
        agent_actor_id: "actor-codex",
        revision: 2,
        summary: "Prefers concise reports",
        memory: "# Standing Facts\n- Old rule",
        updated_at: createdAt,
        journal_months: [],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory/history",
      () => ({
        items: [
          {
            id: "rev_2",
            revision: 2,
            source: "human_edit",
            actor_id: "actor-jenny",
            note: "Updated rule",
            before_summary: "Prefers concise reports",
            after_summary: "Prefers concise reports",
            before_memory: "# Standing Facts\n- Old rule",
            after_memory: "# Standing Facts\n- New rule",
            added_lines: 1,
            removed_lines: 1,
            created_at: createdAt,
          },
        ],
        has_more: false,
      }),
    );

    await setLanguage("zh-CN");
    renderPanel(runtime);

    const textarea = await screen.findByLabelText(zhCN.agentMemory.memoryLabel);
    fireEvent.change(textarea, {
      target: { value: "# Standing Facts\n- New rule" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: zhCN.agentMemory.previewDiffToggle }),
    );

    const addedLine = screen.getByText(/\+ - New rule/);
    const removedLine = screen.getByText(/- - Old rule/);
    expect(addedLine.className).toContain(
      "bg-[var(--app-status-success-surface)]",
    );
    expect(addedLine.className).toContain(
      "text-[var(--app-status-success-text)]",
    );
    expect(removedLine.className).toContain(
      "bg-[var(--app-status-danger-surface)]",
    );
    expect(removedLine.className).toContain(
      "text-[var(--app-status-danger-text)]",
    );
    expect(addedLine.className).not.toContain("dark:");
    expect(removedLine.className).not.toContain("dark:");

    fireEvent.click(
      screen.getByRole("tab", { name: zhCN.agentMemory.subtabHistory }),
    );
    expect(
      await screen.findByText(
        formatDateTime(createdAt, undefined, formatLocale("zh-CN")),
      ),
    ).toBeVisible();
  });

  it.each([
    ["missing items", {}],
    ["null items", { items: null, has_more: false }],
    ["non-array items", { items: "invalid", has_more: false }],
  ])(
    "falls back to empty history state when history payload has %s",
    async (_label, historyPayload) => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/memory",
        () => ({
          agent_actor_id: "actor-codex",
          revision: 1,
          summary: "Summary",
          memory: "# Facts",
          updated_at: "2026-12-06T10:00:00Z",
          journal_months: null as never,
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/memory/history",
        () => historyPayload,
      );

      renderPanel(runtime);
      await screen.findByLabelText("Memory Markdown");
      fireEvent.click(screen.getByRole("tab", { name: "History (90d)" }));
      expect(
        await screen.findByText(
          "No memory revisions recorded in the last 90 days.",
        ),
      ).toBeVisible();
    },
  );

  it("renders revisions with unknown or missing source values without throwing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      () => ({
        agent_actor_id: "actor-codex",
        revision: 3,
        summary: "Summary",
        memory: "# Facts",
        updated_at: "2026-12-06T10:00:00Z",
        journal_months: [],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory/history",
      () => ({
        items: [
          null,
          {
            id: "rev_unknown",
            revision: 3,
            source: "scheduled_migration",
            actor_id: "actor-system",
            note: "Migrated entries",
            before_summary: "Old",
            after_summary: "New",
            before_memory: "a",
            after_memory: "b",
            added_lines: 1,
            removed_lines: 1,
            created_at: "2026-12-06T10:00:00Z",
          },
          {
            id: "rev_no_source",
            revision: 2,
            source: "",
            actor_id: "actor-system",
            note: "Missing source entry",
            before_summary: "",
            after_summary: "",
            before_memory: "",
            after_memory: "a",
            added_lines: 1,
            removed_lines: 0,
            created_at: "2026-12-05T10:00:00Z",
          },
        ],
        has_more: false,
      }),
    );

    renderPanel(runtime);
    await screen.findByLabelText("Memory Markdown");
    fireEvent.click(screen.getByRole("tab", { name: "History (90d)" }));

    expect(await screen.findByText("scheduled_migration")).toBeVisible();
    expect(screen.getByText("Migrated entries")).toBeVisible();
    expect(screen.getByText("Missing source entry")).toBeVisible();
  });

  it("supports arrow, Home, and End keyboard navigation with roving tabIndex across memory subtabs", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      () => ({
        agent_actor_id: "actor-codex",
        revision: 1,
        summary: "Summary",
        memory: "# Facts",
        updated_at: "2026-12-06T10:00:00Z",
        journal_months: [],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory/history",
      () => ({ items: [], has_more: false }),
    );

    renderPanel(runtime);
    await screen.findByLabelText("Memory Markdown");

    const editorTab = screen.getByRole("tab", { name: "Memory" });
    const historyTab = screen.getByRole("tab", { name: "History (90d)" });
    const journalTab = screen.getByRole("tab", { name: "Journal" });

    expect(editorTab).toHaveAttribute("aria-selected", "true");
    expect(editorTab).toHaveAttribute("tabindex", "0");
    expect(historyTab).toHaveAttribute("tabindex", "-1");
    expect(journalTab).toHaveAttribute("tabindex", "-1");

    editorTab.focus();
    fireEvent.keyDown(editorTab, { key: "ArrowRight" });
    expect(historyTab).toHaveAttribute("aria-selected", "true");
    expect(historyTab).toHaveAttribute("tabindex", "0");
    expect(editorTab).toHaveAttribute("tabindex", "-1");
    expect(historyTab).toHaveFocus();

    fireEvent.keyDown(historyTab, { key: "ArrowRight" });
    expect(journalTab).toHaveAttribute("aria-selected", "true");
    expect(journalTab).toHaveAttribute("tabindex", "0");
    expect(journalTab).toHaveFocus();

    fireEvent.keyDown(journalTab, { key: "ArrowRight" });
    expect(editorTab).toHaveAttribute("aria-selected", "true");
    expect(editorTab).toHaveFocus();

    fireEvent.keyDown(editorTab, { key: "ArrowLeft" });
    expect(journalTab).toHaveAttribute("aria-selected", "true");
    expect(journalTab).toHaveFocus();

    fireEvent.keyDown(journalTab, { key: "Home" });
    expect(editorTab).toHaveAttribute("aria-selected", "true");
    expect(editorTab).toHaveFocus();

    fireEvent.keyDown(editorTab, { key: "End" });
    expect(journalTab).toHaveAttribute("aria-selected", "true");
    expect(journalTab).toHaveFocus();
  });

  it("blocks same-tick double clicks on Save and Undo so stale expected_revision cannot trigger 409 (#1445)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      () => ({
        agent_actor_id: "actor-codex",
        revision: 4,
        summary: "Summary",
        memory: "# Initial",
        updated_at: "2026-12-06T10:00:00Z",
        journal_months: [],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory/history",
      () => ({
        items: [
          {
            id: "rev-4",
            revision: 4,
            source: "manual",
            note: "Edited",
            before_memory: "# Old",
            after_memory: "# Initial",
            added_lines: 1,
            removed_lines: 1,
            created_at: "2026-12-06T10:00:00Z",
          },
        ],
        has_more: false,
      }),
    );
    let resolveSave!: (value: unknown) => void;
    const putSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      putSpy,
    );
    let resolveUndo!: (value: unknown) => void;
    const undoSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveUndo = resolve;
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory/undo",
      undoSpy,
    );

    renderPanel(runtime);
    const editor = await screen.findByLabelText("Memory Markdown");
    fireEvent.change(editor, { target: { value: "# Updated" } });

    const saveBtn = screen.getByRole("button", { name: "Save memory" });
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1));
    resolveSave({
      state: {
        agent_actor_id: "actor-codex",
        revision: 5,
        summary: "Summary",
        memory: "# Updated",
        updated_at: "2026-12-06T10:05:00Z",
        journal_months: [],
      },
    });
    await screen.findByText(/Saved revision v5\./i);

    fireEvent.click(screen.getByRole("tab", { name: "History (90d)" }));
    const undoBtn = await screen.findByRole("button", { name: "Undo" });
    fireEvent.click(undoBtn);
    fireEvent.click(undoBtn);
    await waitFor(() => expect(undoSpy).toHaveBeenCalledTimes(1));
    resolveUndo({
      skipped_conflicts: [],
      state: {
        agent_actor_id: "actor-codex",
        revision: 6,
        summary: "Summary",
        memory: "# Old",
        updated_at: "2026-12-06T10:06:00Z",
        journal_months: [],
      },
    });
  });
});
