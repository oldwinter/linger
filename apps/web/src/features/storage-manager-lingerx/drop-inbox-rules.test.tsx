import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import storageZh from "@/i18n/locales/lingerx/storage-manager.zh-CN.json";

import {
  DEFAULT_DROP_INBOX_RULES,
  normalizeDropInboxRules,
  parseDropInboxRulesMarkdown,
  renderDropInboxRulesMarkdown,
} from "./drop-inbox-rules-codec";
import { StorageAssistantFoldersPanel } from "./storage-assistant-folders-panel";
import type {
  DesktopAssistantDropInboxStatus,
  DesktopAssistantWorkspacesSummary,
} from "./storage-manager-client";

const TENANT_ID = "tenant-drop-test";

afterEach(async () => {
  await setLanguage("en");
});

function makeAgent(): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: "Procurement Analyst",
      handle: "@procurement",
      id: "actor-proc-1",
      kind: "agent",
      tenant_id: TENANT_ID,
    },
    agent_management_id: "mgmt-proc-1",
    agent_type: "general",
    configuration_revision: 1,
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      display_name: "Owner",
      id: "actor-owner",
      kind: "human",
      tenant_id: TENANT_ID,
    },
    description: "Compares supplier quotes",
    instructions: "Compare quotes carefully.",
    runtime: { model: "claude-sonnet-4" },
    skill_bindings: [],
    status: "active",
    updated_at: "2026-12-20T00:00:00Z",
    visibility_scope: "sponsor",
  };
}

function makeSummary(): DesktopAssistantWorkspacesSummary {
  return {
    assistants: [
      {
        activeTask: false,
        agentId: "mgmt-proc-1",
        bytes: 4096,
        displayName: "Procurement Analyst",
        effectivePath: "/Users/demo/LingerX/Assistants/Procurement Analyst",
        entryCount: 2,
        exists: true,
        folderName: "Procurement Analyst",
        incomplete: false,
        isCustomOverride: false,
        legacy: {
          bytes: 0,
          fileCount: 0,
          hasLegacyOutputs: false,
          incomplete: false,
        },
      },
    ],
    daemonStatus: "online",
    defaultRoot: "/Users/demo/LingerX/Assistants",
    effectiveDefaultRoot: "/Users/demo/LingerX/Assistants",
    incomplete: false,
    isCustomDefaultRoot: false,
    scannedAtMs: 1_735_123_200_000,
  };
}

function makeDropStatus(
  overrides: Partial<DesktopAssistantDropInboxStatus> = {},
): DesktopAssistantDropInboxStatus {
  const rules = normalizeDropInboxRules({
    ...DEFAULT_DROP_INBOX_RULES,
    ...(overrides.rules ?? {}),
  });
  return {
    agent_id: "mgmt-proc-1",
    enabled: false,
    inbox_path: "/Users/demo/LingerX/Assistants/Procurement Analyst/Inbox",
    outbox_path: "/Users/demo/LingerX/Assistants/Procurement Analyst/Outbox",
    processed_count: 0,
    rejected_count: 0,
    rules,
    rules_exists: true,
    rules_path:
      "/Users/demo/LingerX/Assistants/Procurement Analyst/Inbox/_RULES.md",
    watcher_running: false,
    workspace_path: "/Users/demo/LingerX/Assistants/Procurement Analyst",
    ...overrides,
  };
}

describe("drop-inbox-rules-codec", () => {
  it("renders and parses YAML frontmatter round-trip with fail-closed clamping", () => {
    const rendered = renderDropInboxRulesMarkdown({
      airgap_only: true,
      auto_ocr: "local",
      debounce_sec: 5,
      enabled: true,
      instructions: "Compare vendor quotes and save a table to Outbox/.",
      max_budget_usd: 2.5,
      move_to_processed: true,
      output_format: "markdown",
    });

    const parsed = parseDropInboxRulesMarkdown(rendered);
    expect(parsed.ok).toBe(true);
    expect(parsed.rules).toEqual({
      airgap_only: true,
      auto_ocr: "local",
      debounce_sec: 5,
      enabled: true,
      instructions: "Compare vendor quotes and save a table to Outbox/.",
      max_budget_usd: 2.5,
      move_to_processed: true,
      output_format: "markdown",
    });

    // Missing frontmatter MUST stay enabled=false fail-closed.
    const plain = parseDropInboxRulesMarkdown("Only markdown instructions.");
    expect(plain.ok).toBe(true);
    expect(plain.rules.enabled).toBe(false);
    expect(plain.rules.instructions).toBe("Only markdown instructions.");

    // Unterminated frontmatter fails cleanly.
    expect(
      parseDropInboxRulesMarkdown("---\nenabled: true\nno closing fence").ok,
    ).toBe(false);

    // Unknown frontmatter keys fail closed (matching Go KnownFields(true)).
    const unknownKeyRes = parseDropInboxRulesMarkdown(
      "---\nenabled: false\nairgap: true\n---\nInstructions.",
    );
    expect(unknownKeyRes.ok).toBe(false);
    expect(unknownKeyRes.error).toBe("unknown_frontmatter_key");
    expect(unknownKeyRes.unknownKey).toBe("airgap");

    // Out-of-range bounds clamp safely.
    const clamped = normalizeDropInboxRules({
      debounce_sec: 9999,
      max_budget_usd: -5,
    });
    expect(clamped.debounce_sec).toBe(300);
    expect(clamped.max_budget_usd).toBe(0);
  });
});

describe("StorageAssistantFoldersPanel Living Drop-Folder rules modal (#45)", () => {
  it("opens #2000 MarkdownPreviewEditor for _RULES.md, reflects honest off/watching states, and toggles watcher", async () => {
    const getDropInbox = vi.fn(async () => makeDropStatus());
    const configureDropInbox = vi.fn(async (req) =>
      makeDropStatus({
        enabled: req.enabled === true,
        processed_count: 3,
        rejected_count: 1,
        rules: {
          ...DEFAULT_DROP_INBOX_RULES,
          enabled: req.enabled === true,
        },
        watcher_running: req.enabled === true,
      }),
    );

    render(
      <StorageAssistantFoldersPanel
        agents={[makeAgent()]}
        busyActionKey={null}
        isDesktopAvailable
        loadError={false}
        loading={false}
        migrationReceipt={null}
        mode="simple"
        onClearOverride={vi.fn()}
        onConfigureDropInbox={configureDropInbox}
        onDismissMigrationReceipt={vi.fn()}
        onGetDropInbox={getDropInbox}
        onMigrateLegacy={vi.fn(async () => {})}
        onOpenFolder={vi.fn()}
        onPickDefaultRoot={vi.fn()}
        onPickOverride={vi.fn()}
        onResetDefaultRoot={vi.fn()}
        onRetry={vi.fn()}
        summary={makeSummary()}
        tenantId={TENANT_ID}
      />,
    );

    const rulesBtn = screen.getByTestId(
      "assistant-inbox-rules-btn-mgmt-proc-1",
    );
    expect(rulesBtn).toHaveTextContent("Inbox rules");
    fireEvent.click(rulesBtn);

    const dialog = await screen.findByTestId("drop-inbox-rules-dialog");
    expect(dialog).toBeVisible();
    await waitFor(() => expect(getDropInbox).toHaveBeenCalledTimes(1));

    // Default off state MUST NOT render fake green watcher badge.
    const statusBadge = screen.getByTestId("drop-inbox-status-badge");
    expect(statusBadge).toHaveAttribute("data-watcher-active", "false");
    expect(statusBadge).toHaveTextContent("Off (default)");
    expect(statusBadge.className).not.toContain("status-success");

    // #2000 MarkdownPreviewEditor mounts with _RULES.md visual YAML property table.
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();
    expect(await screen.findByTestId("md-properties-table")).toBeVisible();
    expect(screen.getByTestId("md-prop-row-debounce_sec")).toBeVisible();

    // Toggling airgap_only in the #2000 property table and saving calls configureDropInbox with updated _RULES.md.
    // Because the mock daemon returns default rules without echoing rules_markdown, the dialog honestly recalibrates
    // from updated.rules and surfaces a partial-sync notice instead of pretending body edits persisted.
    fireEvent.click(screen.getByTestId("md-prop-boolean-airgap_only"));
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() =>
      expect(configureDropInbox).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "mgmt-proc-1",
          enabled: false,
          rulesMarkdown: expect.stringContaining("airgap_only: true"),
        }),
      ),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only the enable switch was synced by the local service",
    );

    // Enabling calls PUT configureDropInbox with enabled: true and turns live.
    const toggleBtn = screen.getByTestId("drop-inbox-toggle-btn");
    expect(toggleBtn).toHaveAttribute("data-voice-risk", "confirm");
    fireEvent.click(toggleBtn);

    await waitFor(() =>
      expect(configureDropInbox).toHaveBeenCalledWith({
        agentId: "mgmt-proc-1",
        enabled: true,
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("drop-inbox-status-badge")).toHaveAttribute(
        "data-watcher-active",
        "true",
      ),
    );
    expect(screen.getByTestId("drop-inbox-status-badge")).toHaveTextContent(
      "Watching Inbox/",
    );
    expect(dialog).toHaveTextContent("3 processed · 1 skipped");
  });

  it("degrades calmly without fake green when Desktop bridge omits drop-inbox APIs and supports zh-CN", async () => {
    await setLanguage("zh-CN");

    render(
      <StorageAssistantFoldersPanel
        agents={[makeAgent()]}
        busyActionKey={null}
        isDesktopAvailable
        loadError={false}
        loading={false}
        migrationReceipt={null}
        mode="expert"
        onClearOverride={vi.fn()}
        onDismissMigrationReceipt={vi.fn()}
        onMigrateLegacy={vi.fn(async () => {})}
        onOpenFolder={vi.fn()}
        onPickDefaultRoot={vi.fn()}
        onPickOverride={vi.fn()}
        onResetDefaultRoot={vi.fn()}
        onRetry={vi.fn()}
        summary={makeSummary()}
        tenantId={TENANT_ID}
      />,
    );

    const rulesBtn = screen.getByTestId(
      "assistant-inbox-rules-btn-mgmt-proc-1",
    );
    expect(rulesBtn).toHaveTextContent(
      storageZh.storageManager.dropInboxRulesAction,
    );
    fireEvent.click(rulesBtn);

    const dialog = await screen.findByTestId("drop-inbox-rules-dialog");
    expect(dialog).toHaveTextContent(
      storageZh.storageManager.dropInboxStatusOff,
    );
    expect(
      screen.getByTestId("drop-inbox-bridge-unavailable"),
    ).toHaveTextContent(
      storageZh.storageManager.dropInboxBridgeUnavailableHint,
    );
    expect(screen.queryByTestId("drop-inbox-toggle-btn")).toBeNull();
  });
});
