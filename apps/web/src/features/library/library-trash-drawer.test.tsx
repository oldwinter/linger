import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { LibraryTrashDrawer } from "./library-trash-drawer";

const trashItem = {
  format: "plain_text" as const,
  id: "doc-archived",
  owner: {
    display_name: "Ada",
    id: "actor-ada",
    kind: "human" as const,
    tenant_id: "tenant-northstar",
  },
  representation_format: "markdown",
  size_bytes: 2048,
  title: "Archived Report",
  trashed_at: "2026-12-20T08:00:00.000Z",
};

function trashPage() {
  return {
    items: [trashItem],
    logical_size_bytes: 2048,
    page: { has_more: false },
    snapshot_token: "snap-trash",
    total_count: 1,
    total_size_bytes: 2048,
  };
}

function renderDrawer(runtime: ReturnType<typeof createTestTeamHubRuntime>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <LibraryTrashDrawer
          client={runtime.client}
          onClose={() => {}}
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("LibraryTrashDrawer mutation races", () => {
  it("sends one restore for a same-tick double click and retries after failure", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", trashPage);
    let release: (() => void) | undefined;
    let calls = 0;
    runtime.server.on("POST", "/v0/documents/{documentId}/restore", () => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((resolve) => {
          release = () =>
            resolve(
              teamHubErrorResponse(500, "INTERNAL", "restore failed upstream"),
            );
        });
      }
      return undefined;
    });
    renderDrawer(runtime);
    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    const restore = await within(drawer).findByRole("button", {
      name: "Restore Archived Report",
    });

    fireEvent.click(restore);
    fireEvent.click(restore);
    await waitFor(() => expect(calls).toBe(1));

    release?.();
    const alert = await within(drawer).findByRole("alert");
    expect(alert).not.toHaveTextContent("TypeError");
    expect(alert).not.toHaveTextContent("Cannot read properties of null");
    expect(alert.textContent?.length).toBeGreaterThan(0);

    fireEvent.click(restore);
    await waitFor(() => expect(calls).toBe(2));
  });

  it("sends one purge for a same-tick double click and keeps a genuine 409 message", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", trashPage);
    let release: (() => void) | undefined;
    let calls = 0;
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/trash/purge",
      () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<Response>((resolve) => {
            release = () =>
              resolve(
                teamHubErrorResponse(
                  409,
                  "LIBRARY_TRASH_CHANGED",
                  "Trash changed. Refresh and try again.",
                ),
              );
          });
        }
        return {
          freed_bytes: 2048,
          purged_documents: 1,
          skipped_documents: 0,
        };
      },
    );
    renderDrawer(runtime);
    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    fireEvent.click(
      await within(drawer).findByRole("button", { name: /Empty Trash/i }),
    );
    const confirm = await screen.findByRole("dialog", {
      name: "Empty Trash permanently?",
    });
    const purge = within(confirm).getByRole("button", {
      name: "Delete permanently",
    });

    fireEvent.click(purge);
    fireEvent.click(purge);
    await waitFor(() => expect(calls).toBe(1));

    release?.();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Trash changed");
    expect(alert).not.toHaveTextContent("LIBRARY_TRASH_CHANGED");

    fireEvent.click(
      await within(drawer).findByRole("button", { name: /Empty Trash/i }),
    );
    const retryConfirm = await screen.findByRole("dialog", {
      name: "Empty Trash permanently?",
    });
    fireEvent.click(
      within(retryConfirm).getByRole("button", { name: "Delete permanently" }),
    );
    await waitFor(() => expect(calls).toBe(2));
  });

  it("does not open purge confirmation on a same-tick click after restore", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", () => ({
      ...trashPage(),
      items: [trashItem, { ...trashItem, id: "doc-old", title: "Old Export" }],
      total_count: 2,
    }));
    let restoreCalls = 0;
    let purgeCalls = 0;
    runtime.server.on("POST", "/v0/documents/{documentId}/restore", () => {
      restoreCalls += 1;
      return new Promise<undefined>(() => undefined);
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/trash/purge",
      () => {
        purgeCalls += 1;
        return { freed_bytes: 0, purged_documents: 0, skipped_documents: 0 };
      },
    );
    renderDrawer(runtime);
    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    await within(drawer).findByText("Old Export");
    fireEvent.click(
      within(drawer).getByRole("checkbox", { name: "Select all" }),
    );
    const restore = within(drawer).getByRole("button", {
      name: "Restore Old Export",
    });
    const purgeSelected = within(drawer).getByRole("button", {
      name: "Delete permanently (2)",
    });
    const emptyTrash = within(drawer).getByRole("button", {
      name: /Empty Trash/i,
    });

    fireEvent.click(restore);
    fireEvent.click(emptyTrash);
    fireEvent.click(purgeSelected);

    expect(
      screen.queryByRole("dialog", { name: "Empty Trash permanently?" }),
    ).toBeNull();
    expect(
      screen.queryByRole("dialog", {
        name: "Delete selected files permanently?",
      }),
    ).toBeNull();
    await waitFor(() => expect(restoreCalls).toBe(1));
    expect(purgeCalls).toBe(0);
  });

  it("blocks Empty Trash while a restore is still in flight", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", trashPage);
    let releaseRestore: (() => void) | undefined;
    const restoreCalls: string[] = [];
    const purgeCalls: string[] = [];
    runtime.server.on("POST", "/v0/documents/{documentId}/restore", () => {
      restoreCalls.push("restore");
      return new Promise<undefined>((resolve) => {
        releaseRestore = () => resolve(undefined);
      });
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/trash/purge",
      () => {
        purgeCalls.push("purge");
        return {
          freed_bytes: 0,
          purged_documents: 0,
          skipped_documents: 0,
        };
      },
    );
    renderDrawer(runtime);
    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    fireEvent.click(
      await within(drawer).findByRole("button", {
        name: "Restore Archived Report",
      }),
    );
    await waitFor(() => expect(restoreCalls).toHaveLength(1));

    fireEvent.click(
      within(drawer).getByRole("button", { name: /Empty Trash/i }),
    );
    expect(
      screen.queryByRole("dialog", { name: "Empty Trash permanently?" }),
    ).toBeNull();
    expect(purgeCalls).toHaveLength(0);

    releaseRestore?.();
    await waitFor(() =>
      expect(
        within(drawer).getByRole("button", { name: "Restore Archived Report" }),
      ).toBeEnabled(),
    );
  });

  it("does not leak a TypeError when purge returns a null body", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", trashPage);
    vi.spyOn(runtime.client.api, "POST").mockImplementation(((path: string) => {
      if (path.endsWith("/library/trash/purge")) {
        return Promise.resolve({ data: null, response: new Response("null") });
      }
      return Promise.resolve({ data: undefined, response: new Response(null) });
    }) as never);
    renderDrawer(runtime);
    const drawer = await screen.findByRole("dialog", { name: "Trash" });
    fireEvent.click(
      await within(drawer).findByRole("button", { name: /Empty Trash/i }),
    );
    fireEvent.click(
      within(
        await screen.findByRole("dialog", { name: "Empty Trash permanently?" }),
      ).getByRole("button", { name: "Delete permanently" }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not clear Trash.");
    expect(alert.textContent).not.toMatch(/TypeError|purged_documents/);
  });
});
