import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  collectVoiceElements,
  offeredVoiceElement,
  voiceRiskyTarget,
} from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { setLanguage, translate } from "@/i18n/language";

import { WikiCurationPanel } from "./wiki-curation-panel";
import { wikiMessages as m } from "./wiki.messages";

function renderPanel(
  runtime = createTestTeamHubRuntime(),
  pageKey = "projects/lingerx",
) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  return {
    queryClient,
    runtime,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiCurationPanel pageKey={pageKey} tenantId="tenant-northstar" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("WikiCurationPanel", () => {
  it("pins a fact, edits it, deletes it, and persists page hide/archive state to TeamHub", async () => {
    const { runtime } = renderPanel();

    fireEvent.click(
      await screen.findByRole("button", {
        name: translate(m.curationPinFactAction),
      }),
    );

    fireEvent.change(
      screen.getByPlaceholderText(translate(m.curationSectionPlaceholder)),
      { target: { value: "Overview" } },
    );
    fireEvent.change(
      screen.getByPlaceholderText(translate(m.curationPinnedFactPlaceholder)),
      { target: { value: "Runs locally on macOS Apple Silicon 24GB." } },
    );
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.curationSave) }),
    );

    expect(
      await screen.findByText("Runs locally on macOS Apple Silicon 24GB.", {
        selector: "p",
      }),
    ).toBeVisible();
    expect(screen.getByText("Overview")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Edit curation note: Overview" }),
    );
    fireEvent.change(
      screen.getByPlaceholderText(translate(m.curationPinnedFactPlaceholder)),
      {
        target: {
          value: "Runs locally on Apple Silicon 24GB with 15.5 GiB cap.",
        },
      },
    );
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.curationSave) }),
    );

    expect(
      await screen.findByText(
        "Runs locally on Apple Silicon 24GB with 15.5 GiB cap.",
        { selector: "p" },
      ),
    ).toBeVisible();

    // Clicking remove opens a confirmation dialog instead of deleting immediately.
    fireEvent.click(
      screen.getByRole("button", { name: "Remove curation note: Overview" }),
    );
    const confirmDialog = screen.getByRole("dialog", {
      name: translate(m.curationDeleteConfirmTitle),
    });
    expect(confirmDialog).toHaveTextContent(
      translate(m.curationDeleteConfirmDescription),
    );
    expect(
      screen.getByText(
        "Runs locally on Apple Silicon 24GB with 15.5 GiB cap.",
        {
          selector: "p",
        },
      ),
    ).toBeVisible();

    // Cancel keeps the annotation intact.
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: translate(commonMessages.cancel),
      }),
    );
    expect(
      screen.queryByRole("dialog", {
        name: translate(m.curationDeleteConfirmTitle),
      }),
    ).toBeNull();
    expect(
      screen.getByText(
        "Runs locally on Apple Silicon 24GB with 15.5 GiB cap.",
        {
          selector: "p",
        },
      ),
    ).toBeVisible();

    // Confirm permanently deletes the annotation.
    fireEvent.click(
      screen.getByRole("button", { name: "Remove curation note: Overview" }),
    );
    const secondDialog = screen.getByRole("dialog", {
      name: translate(m.curationDeleteConfirmTitle),
    });
    fireEvent.click(
      within(secondDialog).getByRole("button", {
        name: translate(m.curationDeleteConfirmAction),
      }),
    );
    await waitFor(() => {
      expect(
        screen.queryByText(
          "Runs locally on Apple Silicon 24GB with 15.5 GiB cap.",
        ),
      ).toBeNull();
    });
    expect(
      screen.queryByRole("dialog", {
        name: translate(m.curationDeleteConfirmTitle),
      }),
    ).toBeNull();

    // Archive and then restore through server-backed display state API.
    const archiveButton = await screen.findByRole("button", {
      name: translate(m.archive),
    });
    await waitFor(() => expect(archiveButton).not.toBeDisabled());
    fireEvent.click(archiveButton);

    expect(await screen.findByText(translate(m.archivedBadge))).toBeVisible();
    const putCalls = runtime.server.requestsTo(
      "PUT",
      "/v0/tenants/{tenantId}/personal-wiki/display-states",
    );
    expect(putCalls.length).toBeGreaterThanOrEqual(1);

    fireEvent.click(
      await screen.findByRole("button", { name: translate(m.restore) }),
    );
    await waitFor(() => {
      expect(screen.queryByText(translate(m.archivedBadge))).toBeNull();
    });
  });

  it.each(["en", "zh-CN"] as const)(
    "offers editing a note about sending without offering removal (%s)",
    async (language) => {
      await setLanguage(language);
      const target =
        language === "en" ? "Send draft" : "\u53d1\u9001\u8349\u7a3f";
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/annotations",
        () => ({
          items: [
            {
              id: "note-1",
              kind: "pinned_fact",
              content: "Sample outline",
              target_section: target,
            },
          ],
        }),
      );
      renderPanel(runtime);
      const item = (await screen.findByText("Sample outline")).closest("li")!;
      const [edit, remove] = within(item).getAllByRole("button");
      for (const control of [edit!, remove!]) {
        control.getBoundingClientRect = () => new DOMRect(10, 10, 100, 30);
      }
      expect(
        collectVoiceElements().map(({ id }) => offeredVoiceElement(id)),
      ).toEqual([edit]);
      // A scoped accessible name can include the section or the note itself.
      expect(voiceRiskyTarget(edit, target)).toBe(false);
      expect(remove).toHaveAttribute("data-voice-risk", "never");
      expect(voiceRiskyTarget(remove, target)).toBe(true);
      fireEvent.click(edit!);
      expect(screen.getByDisplayValue("Sample outline")).toBeVisible();
      expect(
        screen.getByRole("button", { name: translate(m.curationSave) }),
      ).not.toHaveAttribute("data-voice-readonly");
      expect(
        runtime.server.requests.every((request) => request.method === "GET"),
      ).toBe(true);
    },
  );

  it("shows a review link when pending Agent proposals target this page", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => ({
        items: [
          {
            content: "Update PostgreSQL requirement.",
            created_at: "2026-12-13T01:00:00Z",
            decision_note: "",
            id: "wprop_page_1",
            kind: "correction",
            owner_actor_id: "actor_owner",
            page_key: "Projects/LingerX.md",
            proposer_actor_id: "actor_arch",
            proposer_display_name: "Architecture Bot",
            source_refs: ["PR #1115"],
            status: "pending",
            target_section: "Storage",
            tenant_id: "tenant-northstar",
            title: "PostgreSQL 17 baseline",
            updated_at: "2026-12-13T01:00:00Z",
          },
        ],
        pending_count: 1,
      }),
    );

    renderPanel(runtime, "projects/lingerx");

    expect(
      await screen.findByText("1 pending Agent proposal for this page"),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Review proposals" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library/wiki?tab=wiki");
  });

  it("blocks same-tick double-click on create, update, and delete and releases locks after failure", async () => {
    await setLanguage("en");
    const runtime = createTestTeamHubRuntime();
    let createCalls = 0;
    let patchCalls = 0;
    let deleteCalls = 0;
    const stored: Array<{
      content: string;
      id: string;
      kind: string;
      target_section: string;
    }> = [];
    let releaseCreate!: () => void;
    let releasePatch!: () => void;
    let releaseDelete!: () => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/annotations",
      () => ({ items: [...stored] }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/annotations",
      async ({ body }) => {
        const input = body as {
          content: string;
          kind: string;
          target_section?: string;
        };
        const created = {
          content: input.content,
          id: "ann-locked-1",
          kind: input.kind,
          target_section: input.target_section ?? "",
        };
        stored.push(created);
        return created;
      },
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-wiki/annotations/{annotationId}",
      async ({ body, params }) => {
        patchCalls += 1;
        await new Promise<void>((r) => {
          releasePatch = r;
        });
        const input = body as { content: string };
        const found = stored.find((item) => item.id === params.annotationId);
        if (found) found.content = input.content;
        return found ?? { id: params.annotationId, content: input.content };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-wiki/annotations/{annotationId}",
      async ({ params }) => {
        const idx = stored.findIndex((item) => item.id === params.annotationId);
        if (idx >= 0) stored.splice(idx, 1);
        return { ok: true };
      },
    );

    const origPost = runtime.client.api.POST.bind(runtime.client.api);
    vi.spyOn(runtime.client.api, "POST").mockImplementation((async (
      path: string,
      options: unknown,
    ) => {
      if (path === "/v0/tenants/{tenantId}/personal-wiki/annotations") {
        createCalls += 1;
        if (createCalls === 1) {
          await new Promise<void>((r) => {
            releaseCreate = r;
          });
          throw new TypeError(
            "Cannot read properties of null (reading 'annotation')",
          );
        }
      }
      return origPost(path as never, options as never);
    }) as never);
    const origDelete = runtime.client.api.DELETE.bind(runtime.client.api);
    vi.spyOn(runtime.client.api, "DELETE").mockImplementation((async (
      path: string,
      options: unknown,
    ) => {
      if (
        path ===
        "/v0/tenants/{tenantId}/personal-wiki/annotations/{annotationId}"
      ) {
        deleteCalls += 1;
        if (deleteCalls === 1) {
          await new Promise<void>((r) => {
            releaseDelete = r;
          });
          throw new TypeError(
            "Cannot read properties of undefined (reading 'deleted')",
          );
        }
      }
      return origDelete(path as never, options as never);
    }) as never);

    renderPanel(runtime);

    // 1. Create: same-tick double-click fires strictly 1 POST, sanitizes TypeError, and releases lock.
    fireEvent.click(
      await screen.findByRole("button", {
        name: translate(m.curationPinFactAction),
      }),
    );
    fireEvent.change(
      screen.getByPlaceholderText(translate(m.curationPinnedFactPlaceholder)),
      { target: { value: "Single-flight create test." } },
    );
    const saveBtn = screen.getByRole("button", {
      name: translate(m.curationSave),
    });
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(createCalls).toBe(1));
    releaseCreate();

    const saveAlert = await screen.findByRole("alert");
    expect(saveAlert).toHaveTextContent(translate(m.curationSaveFailed));
    expect(saveAlert.textContent).not.toMatch(
      /TypeError|Cannot read properties/i,
    );
    expect(createCalls).toBe(1);

    // Retry create succeeds after lock release.
    await waitFor(() => expect(saveBtn).toBeEnabled());
    fireEvent.click(saveBtn);
    expect(
      await screen.findByText("Single-flight create test.", { selector: "p" }),
    ).toBeVisible();
    expect(createCalls).toBe(2);

    // 2. Update: same-tick double-click fires strictly 1 PATCH.
    fireEvent.click(
      screen.getByRole("button", { name: /Edit curation note/i }),
    );
    fireEvent.change(
      screen.getByPlaceholderText(translate(m.curationPinnedFactPlaceholder)),
      { target: { value: "Single-flight update test." } },
    );
    const updateBtn = screen.getByRole("button", {
      name: translate(m.curationSave),
    });
    fireEvent.click(updateBtn);
    fireEvent.click(updateBtn);
    await waitFor(() => expect(patchCalls).toBe(1));
    releasePatch();
    expect(
      await screen.findByText("Single-flight update test.", { selector: "p" }),
    ).toBeVisible();
    expect(patchCalls).toBe(1);

    // 3. Delete: same-tick double-click fires strictly 1 DELETE, sanitizes TypeError, and retry works.
    fireEvent.click(
      screen.getByRole("button", { name: /Remove curation note/i }),
    );
    const confirmDialog = screen.getByRole("dialog", {
      name: translate(m.curationDeleteConfirmTitle),
    });
    const confirmBtn = within(confirmDialog).getByRole("button", {
      name: translate(m.curationDeleteConfirmAction),
    });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(deleteCalls).toBe(1));
    releaseDelete();

    const deleteAlert = await within(confirmDialog).findByRole("alert");
    expect(deleteAlert).toHaveTextContent(translate(m.curationDeleteFailed));
    expect(deleteAlert.textContent).not.toMatch(
      /TypeError|Cannot read properties/i,
    );
    expect(deleteCalls).toBe(1);

    await waitFor(() => expect(confirmBtn).toBeEnabled());
    fireEvent.click(confirmBtn);
    await waitFor(() =>
      expect(screen.queryByText("Single-flight update test.")).toBeNull(),
    );
    expect(deleteCalls).toBe(2);
  });

  it("ignores null or malformed entries in annotations and proposals lists without crashing", async () => {
    await setLanguage("en");
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/annotations",
      () => ({
        items: [
          null,
          "bad",
          { id: "missing-content", kind: "pinned_fact" },
          {
            content: "Valid pinned fact survives malformed siblings.",
            id: "ann-good",
            kind: "pinned_fact",
            target_section: null,
          },
        ],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => ({
        items: [
          null,
          {
            content: "Keep storage baseline.",
            created_at: "2026-12-13T01:00:00Z",
            decision_note: "",
            id: "wprop_good_1",
            kind: "correction",
            owner_actor_id: "actor_owner",
            page_key: "Projects/LingerX.md",
            proposer_actor_id: "actor_arch",
            proposer_display_name: "Architecture Bot",
            source_refs: [],
            status: "pending",
            target_section: "Storage",
            tenant_id: "tenant-northstar",
            title: "Storage baseline",
            updated_at: "2026-12-13T01:00:00Z",
          },
        ],
        pending_count: 1,
      }),
    );

    renderPanel(runtime, "projects/lingerx");

    expect(
      await screen.findByText("Valid pinned fact survives malformed siblings."),
    ).toBeVisible();
    expect(
      await screen.findByText("1 pending Agent proposal for this page"),
    ).toBeVisible();
  });

  it("blocks same-tick Hide + Archive concurrent PUTs, sanitizes ENOENT/null failures, and unlocks for retry", async () => {
    await setLanguage("en");
    const runtime = createTestTeamHubRuntime();
    let putCalls = 0;
    let releaseFirst!: () => void;
    let mode: "enoent" | "null" | "ok" = "enoent";

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-wiki/display-states",
      async ({ body }) => {
        putCalls += 1;
        if (putCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        if (mode === "enoent") {
          return new Response(
            JSON.stringify({
              error: {
                code: "STORAGE_UNAVAILABLE",
                message: "ENOENT: open /var/run/secret.sock",
              },
            }),
            {
              headers: { "Content-Type": "application/json" },
              status: 500,
            },
          );
        }
        if (mode === "null") {
          return new Response("null", {
            headers: { "Content-Type": "application/json" },
            status: 200,
          });
        }
        const updates = (
          body as { updates: Array<{ page_key: string; state?: string }> }
        ).updates;
        return {
          states: updates
            .filter((u) => u.state)
            .map((u) => ({
              page_key: u.page_key,
              state: u.state,
              updated_at: "2026-12-30T10:00:00Z",
            })),
        };
      },
    );

    renderPanel(runtime);
    const hideBtn = await screen.findByRole("button", {
      name: translate(m.hide),
    });
    const archiveBtn = screen.getByRole("button", {
      name: translate(m.archive),
    });
    await waitFor(() => expect(hideBtn).toBeEnabled());

    // Same-tick Hide + Archive must issue strictly 1 PUT.
    fireEvent.click(hideBtn);
    fireEvent.click(archiveBtn);
    await waitFor(() => expect(putCalls).toBe(1));
    releaseFirst();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(translate(m.updatePaused));
    expect(alert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
    expect(putCalls).toBe(1);

    // Retry with 200 OK null -> fails closed cleanly and unlocks.
    mode = "null";
    const archiveAfterRollback = await screen.findByRole("button", {
      name: translate(m.archive),
    });
    await waitFor(() => expect(archiveAfterRollback).toBeEnabled());
    fireEvent.click(archiveAfterRollback);
    await waitFor(() => expect(putCalls).toBe(2));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      translate(m.updatePaused),
    );

    // Retry with valid response succeeds cleanly; double-click Restore fires strictly 1 PUT.
    mode = "ok";
    const archiveForSuccess = await screen.findByRole("button", {
      name: translate(m.archive),
    });
    await waitFor(() => expect(archiveForSuccess).toBeEnabled());
    fireEvent.click(archiveForSuccess);
    expect(await screen.findByText(translate(m.archivedBadge))).toBeVisible();
    expect(putCalls).toBe(3);

    const restoreBtn = await screen.findByRole("button", {
      name: translate(m.restore),
    });
    await waitFor(() => expect(restoreBtn).toBeEnabled());
    fireEvent.click(restoreBtn);
    fireEvent.click(restoreBtn);
    await waitFor(() =>
      expect(screen.queryByText(translate(m.archivedBadge))).toBeNull(),
    );
    expect(putCalls).toBe(4);
  });

  it("blocks concurrent Hide + Archive across sibling mounted panels sharing one QueryClient", async () => {
    await setLanguage("en");
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    let putCalls = 0;
    let releaseFirst!: () => void;
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-wiki/display-states",
      async ({ body }) => {
        putCalls += 1;
        if (putCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        const updates = (
          body as { updates: Array<{ page_key: string; state?: string }> }
        ).updates;
        return {
          states: updates
            .filter((u) => u.state)
            .map((u) => ({
              page_key: u.page_key,
              state: u.state,
              updated_at: "2026-12-30T10:00:00Z",
            })),
        };
      },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiCurationPanel
            pageKey="projects/lingerx"
            tenantId="tenant-northstar"
          />
          <WikiCurationPanel
            pageKey="projects/lingerx"
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const hideButtons = await screen.findAllByRole("button", {
      name: translate(m.hide),
    });
    const archiveButtons = screen.getAllByRole("button", {
      name: translate(m.archive),
    });
    await waitFor(() => expect(hideButtons[0]).toBeEnabled());

    // Click Hide in instance 1 and Archive in instance 2 in the exact same tick.
    fireEvent.click(hideButtons[0]!);
    fireEvent.click(archiveButtons[1]!);
    await waitFor(() => expect(putCalls).toBe(1));
    releaseFirst();

    await waitFor(() =>
      expect(screen.getAllByText(translate(m.hiddenBadge))).toHaveLength(2),
    );
    expect(putCalls).toBe(1);
  });
});
