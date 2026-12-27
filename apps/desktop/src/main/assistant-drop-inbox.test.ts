import { describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import {
  AssistantWorkspacesBridge,
  computeAssistantWorkspacesInstanceId,
} from "./assistant-workspaces.js";
import { registerAssistantWorkspacesIpcHandlers } from "./desktop-ipc-assistant-workspaces.js";
import type { DaemonControlRequester } from "./local-vaults.js";

const route = "/v1/storage/assistant-workspaces/drop-inbox";
const agentId = "helper-1";
const markdown =
  "---\nenabled: false\nmax_budget_usd: 0.125\n---\n\n## Notes\n";
const status = {
  agent_id: agentId,
  workspace_path: "/demo",
  inbox_path: "/demo/Inbox",
  outbox_path: "/demo/Outbox",
  rules_path: "/demo/Inbox/_RULES.md",
  rules_exists: true,
  enabled: false,
  rules: {
    enabled: false,
    debounce_sec: 3,
    airgap_only: false,
    auto_ocr: "local",
    output_format: "markdown",
    max_budget_usd: 0.125,
    move_to_processed: true,
    instructions: "## Notes",
  },
  processed_count: 0,
  rejected_count: 0,
  watcher_running: true,
};

function fixture(requestDaemon?: DaemonControlRequester) {
  let activeHome = "/demo/home";
  const instance = computeAssistantWorkspacesInstanceId({ activeHome });
  const bridge = new AssistantWorkspacesBridge({
    requestDaemon,
    homeDir: "/demo",
    userDataDir: "/demo/data",
    lingerHomeDir: activeHome,
    resolveLingerHome: () => activeHome,
    pickDirectory: vi.fn(),
    openPath: vi.fn(),
  });
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const checkKeys = vi.fn((value: unknown) => value);
  registerAssistantWorkspacesIpcHandlers(
    (key, fn) => handlers.set(key, fn),
    checkKeys,
    bridge,
  );
  return {
    get: handlers.get(IPC.assistantWorkspacesGetDropInbox)!,
    put: handlers.get(IPC.assistantWorkspacesConfigureDropInbox)!,
    instance,
    switchHome: () => {
      activeHome = "/demo/alternate";
    },
    checkKeys,
  };
}

describe("assistant Inbox IPC", () => {
  it("maps only the two local operations and preserves the exact document and instance", async () => {
    const body = { ...status, watcher_active: false, rules_markdown: markdown };
    const request = vi.fn<DaemonControlRequester>(async () => ({
      status: 200,
      body,
    }));
    const { get, put, instance, checkKeys } = fixture(request);
    const options = { headers: { "X-Linger-Assistant-Instance-ID": instance } };
    await expect(get({ agentId })).resolves.toEqual(body);
    expect(request).toHaveBeenCalledWith(
      "GET",
      route + "?agent_id=helper-1",
      undefined,
      options,
    );
    await expect(
      put({ agentId, enabled: false, rulesMarkdown: markdown }),
    ).resolves.toEqual(body);
    expect(request).toHaveBeenLastCalledWith(
      "PUT",
      route,
      { agent_id: agentId, enabled: false, rules_markdown: markdown },
      options,
    );
    await put({ agentId, scaffoldOnly: true });
    expect(request).toHaveBeenLastCalledWith(
      "PUT",
      route,
      { agent_id: agentId, scaffold_only: true },
      options,
    );
    await put({ agentId, enabled: false });
    expect(request).toHaveBeenLastCalledWith(
      "PUT",
      route,
      { agent_id: agentId, enabled: false },
      options,
    );
    expect(checkKeys).toHaveBeenCalledTimes(4);
  });

  it("allows legacy reads and toggles but never retries a partial text write", async () => {
    const request = vi.fn<DaemonControlRequester>(async () => ({
      status: 200,
      body: status,
    }));
    const { get, put } = fixture(request);
    await expect(get({ agentId })).resolves.toEqual(status);
    await expect(put({ agentId, enabled: false })).resolves.toEqual(status);
    await expect(
      put({ agentId, enabled: false, rulesMarkdown: markdown }),
    ).rejects.toThrow("not confirmed");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("keeps request shapes closed and rejects empty or oversized UTF-8 documents before sending", () => {
    const request = vi.fn<DaemonControlRequester>();
    const { get, put } = fixture(request);
    expect(() => get({ agentId, enabled: true })).toThrow();
    for (const req of [
      { agentId },
      { agentId, enabled: true, path: "/demo" },
      { agentId, enabled: true, scaffoldOnly: true },
      { agentId, enabled: true, rulesMarkdown: "  " },
      { agentId, enabled: true, rulesMarkdown: "🙂".repeat(32769) },
      { agentId, enabled: false, rulesMarkdown: null },
      { agentId, rulesMarkdown: markdown },
    ])
      expect(() => put(req)).toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { status: 404, body: status },
    { status: 200, body: { ...status, agent_id: "other" } },
    { status: 200, body: { ...status, instance_id: "other" } },
    { status: 200, body: { ...status, rules: undefined } },
    { status: 200, body: { ...status, rules_exists: false } },
    { status: 200, body: { ...status, enabled: true } },
    { status: 200, body: { ...status, rules_markdown: "" } },
    { status: 200, body: { ...status, rules_markdown: "Earlier document" } },
  ])(
    "rejects an invalid acknowledgement %#",
    async ({ status: code, body }) => {
      const { put } = fixture(async () => ({
        status: code,
        body: { rules_markdown: markdown, ...body },
      }));
      await expect(
        put({ agentId, enabled: false, rulesMarkdown: markdown }),
      ).rejects.toThrow();
    },
  );

  it("rejects disconnected and stale replies", async () => {
    await expect(fixture().get({ agentId })).rejects.toThrow();
    const { get, switchHome } = fixture(async () => {
      switchHome();
      return { status: 200, body: status };
    });
    await expect(get({ agentId })).rejects.toThrow("instance changed");
  });
});
