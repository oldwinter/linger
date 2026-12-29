import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import storageZh from "@/i18n/locales/lingerx/storage-manager.zh-CN.json";

import {
  DEFAULT_DROP_INBOX_RULES,
  normalizeDropInboxRules,
  parseDropInboxRulesMarkdown,
  prepareDropInboxEditorMarkdown,
  renderDropInboxRulesMarkdown,
} from "./drop-inbox-rules-codec";
import DropInboxRulesDialog from "./drop-inbox-rules-dialog";
import { StorageAssistantFoldersPanel } from "./storage-assistant-folders-panel";
import type {
  DesktopAssistantDropInboxStatus,
  DesktopAssistantDropInboxUpdateRequest,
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
  it("round-trips fractional budgets without rounding them to cents", () => {
    const markdown = renderDropInboxRulesMarkdown({ max_budget_usd: 0.125 });
    expect(markdown).toContain("max_budget_usd: 0.125\n");
    expect(parseDropInboxRulesMarkdown(markdown).rules.max_budget_usd).toBe(
      0.125,
    );
  });

  it("restores numeric types after visual edits without rewriting instructions", () => {
    const body = 'debounce_sec: "6"';
    const text = prepareDropInboxEditorMarkdown(
      '---\ndebounce_sec: "7" # seconds\nmax_budget_usd: "0.25"\n---\n' + body,
    );
    expect(parseDropInboxRulesMarkdown(text).rules).toMatchObject({
      debounce_sec: 7,
      max_budget_usd: 0.25,
      instructions: body,
    });
  });

  it("decodes typed YAML and comments without silently substituting defaults", () => {
    const parsed = parseDropInboxRulesMarkdown(
      "---\r\nenabled: true # opt in\r\nairgap_only: yes\r\ndebounce_sec: 7 # seconds\r\nmax_budget_usd: 0.125\r\nauto_ocr: 'off'\r\n---\r\nNotes",
    );
    expect(parsed.ok).toBe(true);
    expect(parsed.rules).toMatchObject({
      enabled: true,
      airgap_only: true,
      debounce_sec: 7,
      max_budget_usd: 0.125,
      auto_ocr: "off",
      instructions: "Notes",
    });
    for (const invalid of [
      'enabled: "true"',
      "enabled: false\nenabled: true",
      "Enabled: true",
      "enabled: maybe",
      "enabled: true\nmissing colon",
      "airgap_only: [true]",
      "max_budget_usd: bad",
      "debounce_sec: later",
      "instructions: body",
    ]) {
      const result = parseDropInboxRulesMarkdown(
        "---\n" + invalid + "\n---\nNotes",
      );
      expect(result.ok, invalid).toBe(false);
      expect(result.rules.enabled).toBe(false);
    }
  });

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
  function openRules(
    initial: DesktopAssistantDropInboxStatus,
    configure?: (
      request: DesktopAssistantDropInboxUpdateRequest,
    ) => Promise<DesktopAssistantDropInboxStatus>,
  ) {
    return render(
      <DropInboxRulesDialog
        agentId="mgmt-proc-1"
        displayName="Analyst"
        effectivePath="/fixture"
        mode="simple"
        onClose={vi.fn()}
        onOpenFolder={vi.fn()}
        onGetDropInbox={async () => initial}
        onConfigureDropInbox={configure}
      />,
    );
  }

  it("keeps Everyday inbox and outbox tooltips on the displayed home path", async () => {
    openRules(makeDropStatus());
    for (const folder of ["Inbox", "Outbox"]) {
      const path = `~/LingerX/Assistants/Procurement Analyst/${folder}`;
      expect(await screen.findByText(path)).toHaveAttribute("title", path);
    }
  });

  it("shows a read-only bridge's status without offering edits or a switch", async () => {
    openRules(
      makeDropStatus({
        enabled: true,
        rules: { ...DEFAULT_DROP_INBOX_RULES, enabled: true },
        watcher_active: false,
      }),
    );
    await screen.findByText("Enabled in rules (watcher paused)");
    expect(screen.getByTestId("drop-inbox-bridge-unavailable")).toBeVisible();
    expect(screen.queryByTestId("drop-inbox-toggle-btn")).toBeNull();
    expect(screen.queryByTestId("md-preview-editor")).toBeNull();
  });

  it.each([
    [undefined, "Enabled in rules (watcher status unknown)", "false"],
    [false, "Enabled in rules (watcher paused)", "false"],
    [true, "Watching this Inbox", "true"],
  ] as const)(
    "uses the assistant watcher flag %s even if the service is running",
    async (flag, label, active) => {
      const status = makeDropStatus({
        enabled: true,
        rules: { ...DEFAULT_DROP_INBOX_RULES, enabled: true },
        watcher_running: true,
        watcher_active: flag,
      });
      openRules(status, vi.fn());
      await screen.findByTestId("md-preview-editor");
      const badge = screen.getByTestId("drop-inbox-status-badge");
      expect(badge).toHaveTextContent(label);
      expect(badge).toHaveAttribute("data-watcher-active", active);
    },
  );

  it.each(["missing", "empty", "different", "rejected"] as const)(
    "retains the exact draft after a %s full-text acknowledgement",
    async (kind) => {
      const updated = { ...DEFAULT_DROP_INBOX_RULES, airgap_only: true };
      const configure = vi.fn(async () => {
        if (kind === "rejected") throw new Error("offline");
        return makeDropStatus({
          rules: updated,
          rules_markdown:
            kind === "missing"
              ? undefined
              : kind === "empty"
                ? ""
                : "Earlier notes",
        });
      });
      openRules(makeDropStatus(), configure);
      fireEvent.click(await screen.findByText("Source"));
      const text = screen.getByTestId("md-source-textarea");
      const draft = renderDropInboxRulesMarkdown(updated);
      fireEvent.change(text, { target: { value: draft } });
      fireEvent.click(screen.getByTestId("md-editor-save"));
      await screen.findByTestId("md-editor-save-error");
      expect(configure).toHaveBeenCalledTimes(1);
      expect(text).toHaveValue(draft);
      expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();
      expect(screen.queryByTestId("md-editor-saved")).toBeNull();
      expect(screen.getByTestId("drop-inbox-toggle-btn")).toBeDisabled();
    },
  );

  it("saves and reopens the acknowledged Markdown without losing precision or comments", async () => {
    let status = makeDropStatus();
    const configure = vi.fn(
      async (request: DesktopAssistantDropInboxUpdateRequest) => {
        const rules = parseDropInboxRulesMarkdown(request.rulesMarkdown!).rules;
        status = makeDropStatus({
          enabled: request.enabled,
          rules,
          rules_markdown: request.rulesMarkdown,
          watcher_active: false,
        });
        return status;
      },
    );
    const view = openRules(status, configure);
    fireEvent.click(await screen.findByText("Source"));
    const draft =
      "---\nenabled: true # opt in\nmax_budget_usd: 0.125\n---\n\n## Notes\n\nKeep **this text**.\n";
    fireEvent.change(screen.getByTestId("md-source-textarea"), {
      target: { value: draft },
    });
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await screen.findByTestId("md-editor-saved");
    expect(configure).toHaveBeenCalledWith({
      agentId: "mgmt-proc-1",
      enabled: true,
      rulesMarkdown: draft,
    });
    view.unmount();
    openRules(status, configure);
    fireEvent.click(await screen.findByText("Source"));
    expect(screen.getByTestId("md-source-textarea")).toHaveValue(draft);
    expect(screen.getByTestId("drop-inbox-status-badge")).toHaveAttribute(
      "data-watcher-active",
      "false",
    );
  });

  it("keeps a dirty draft when the parent refreshes its callbacks", async () => {
    const load = vi.fn(async () => makeDropStatus());
    const configure = vi.fn(
      async (request: DesktopAssistantDropInboxUpdateRequest) =>
        makeDropStatus({
          rules_markdown: request.rulesMarkdown,
          rules: { ...DEFAULT_DROP_INBOX_RULES, airgap_only: true },
        }),
    );
    const view = () => (
      <DropInboxRulesDialog
        agentId="mgmt-proc-1"
        displayName="Analyst"
        effectivePath="/fixture"
        mode="simple"
        onClose={vi.fn()}
        onOpenFolder={vi.fn()}
        onGetDropInbox={() => load()}
        onConfigureDropInbox={configure}
      />
    );
    const { rerender } = render(view());
    fireEvent.click(await screen.findByTestId("md-prop-boolean-airgap_only"));
    rerender(view());
    expect(load).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("md-editor-discard")).toBeVisible();
    expect(screen.getByTestId("drop-inbox-toggle-btn")).toBeDisabled();
    expect(configure).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() =>
      expect(screen.getByTestId("drop-inbox-toggle-btn")).toBeEnabled(),
    );
    expect(configure).toHaveBeenCalledWith(
      expect.objectContaining({
        rulesMarkdown: expect.stringContaining("airgap_only: true"),
      }),
    );
    expect(screen.queryByTestId("drop-inbox-error")).toBeNull();
    expect(screen.queryByTestId("md-editor-discard")).toBeNull();
  });

  it.each(["load failure", "wrong agent"])(
    "keeps writes unavailable on %s",
    async (scenario) => {
      const configure = vi.fn(async () => makeDropStatus());
      render(
        <DropInboxRulesDialog
          agentId="mgmt-proc-1"
          displayName="Analyst"
          effectivePath="/fixture"
          mode="simple"
          onClose={vi.fn()}
          onOpenFolder={vi.fn()}
          onGetDropInbox={async () => {
            if (scenario === "load failure") throw new Error("offline");
            return makeDropStatus({ agent_id: "different" });
          }}
          onConfigureDropInbox={configure}
        />,
      );
      expect(await screen.findByTestId("drop-inbox-error")).toBeVisible();
      expect(screen.getByTestId("drop-inbox-toggle-btn")).toBeDisabled();
      expect(screen.queryByTestId("md-preview-editor")).toBeNull();
      expect(configure).not.toHaveBeenCalled();
    },
  );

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
        watcher_active: req.enabled === true,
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
    // This daemon confirms only the switch. Keep the draft until explicitly discarded.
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
    expect(await screen.findByTestId("drop-inbox-error")).toHaveTextContent(
      "The local service confirmed the switch but did not confirm the full text",
    );

    expect(screen.getByTestId("drop-inbox-toggle-btn")).toBeDisabled();
    fireEvent.click(screen.getByTestId("md-editor-discard"));
    expect(screen.queryByTestId("drop-inbox-error")).toBeNull();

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
      "Watching this Inbox",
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
      storageZh.storageManager.dropInboxStatusUnknown,
    );
    expect(
      screen.getByTestId("drop-inbox-bridge-unavailable"),
    ).toHaveTextContent(
      storageZh.storageManager.dropInboxBridgeUnavailableHint,
    );
    expect(screen.queryByTestId("drop-inbox-toggle-btn")).toBeNull();
  });

  it("normalizes omitted sibling drop-inbox counter without leaking placeholders", async () => {
    const partialStatus = {
      ...makeDropStatus({
        enabled: true,
        rules: { ...DEFAULT_DROP_INBOX_RULES, enabled: true },
        rules_exists: true,
        watcher_running: true,
        watcher_active: true,
        processed_count: 3,
      }),
    } as Record<string, unknown>;
    delete partialStatus.rejected_count;

    openRules(partialStatus as unknown as DesktopAssistantDropInboxStatus);

    const dialog = await screen.findByTestId("drop-inbox-rules-dialog");
    await waitFor(() =>
      expect(dialog).toHaveTextContent("3 processed · 0 skipped"),
    );
    expect(dialog.textContent).not.toMatch(
      /\{rejected\}|\{processed\}|NaN|null/,
    );
  });
});
