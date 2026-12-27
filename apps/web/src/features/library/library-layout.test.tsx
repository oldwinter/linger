import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMediaQueryList,
  defineGlobalProperty,
} from "@/test/global-properties";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { CoreModuleRouteGate } from "@/features/core-modules/core-module-route-gate";
import { CoreModulesProvider } from "@/features/core-modules/core-modules-context";
import { writeDisabledCoreModules } from "@/features/core-modules/core-modules-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { LibraryLayout } from "./library-layout";
import { librarySubpagesMessages as subpages } from "./library-subpages.messages";
import { useWorkspaceTree } from "./workspace-tree";

function createTestStorage(): Storage {
  const values = new Map<string, string>();
  return {
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}

describe("Library layout", () => {
  beforeEach(() => {
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: createTestStorage(),
    });
    window.sessionStorage.clear();
  });

  afterEach(() => {
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  it("shows the persistent Library sidebar on the Workspace home and lets desktop users collapse it", () => {
    renderWorkspace("/t/tenant-northstar/library");

    expect(screen.getByText("Workspace home")).toBeVisible();
    const sidebar = screen.getByRole("complementary", {
      name: "Library sidebar",
    });
    expect(sidebar).toBeVisible();
    expect(
      within(sidebar).getByRole("heading", { level: 2, name: "Library" }),
    ).toBeVisible();
    expect(
      within(sidebar).getByRole("navigation", { name: "Library sections" }),
    ).toBeVisible();
    // Each collection appears strictly once as a unified chevron + view link.
    expect(within(sidebar).queryByText("Files")).toBeNull();
    expect(within(sidebar).getAllByText("My pages")).toHaveLength(1);
    expect(within(sidebar).getAllByText("Shared with me")).toHaveLength(1);
    expect(within(sidebar).getAllByText("Meetings")).toHaveLength(1);
    expect(
      within(sidebar).getByRole("link", { name: "My pages" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      within(sidebar).getByRole("link", { name: "Shared with me" }),
    ).not.toHaveAttribute("aria-current");
    expect(
      within(sidebar).getByRole("link", { name: "Meetings" }),
    ).not.toHaveAttribute("aria-current");
    expect(
      within(sidebar).getByRole("region", { name: "Owned by Me tree" }),
    ).toBeVisible();

    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Hide Library sidebar" }),
    );
    expect(
      screen.queryByRole("complementary", { name: "Library sidebar" }),
    ).toBeNull();
    const expandButton = screen.getByRole("button", {
      name: "Show Library sidebar",
    });
    expect(expandButton).toBeVisible();
    // Collapsed expand button sits in its own in-flow flex rail rather than
    // absolutely overlaying the Library/Wiki page heading (#740).
    expect(expandButton.className).not.toContain("absolute");
    fireEvent.click(expandButton);
    expect(
      screen.getByRole("complementary", { name: "Library sidebar" }),
    ).toBeVisible();
  });

  it("renders the switching sidebar beside an open Document without a title bar", () => {
    renderWorkspace("/t/tenant-northstar/documents/document-plan");

    expect(screen.getByText("Document page")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Search documents" }),
    ).not.toBeInTheDocument();
    // The Workspace has no title bar; the sidebar is the whole chrome.
    expect(
      screen.queryByRole("heading", { level: 1, name: "Library" }),
    ).toBeNull();
    const workspaceSidebar = screen.getByRole("complementary", {
      name: "Library sidebar",
    });
    expect(
      within(workspaceSidebar).getByRole("link", { name: "Back to Library" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library");
    expect(
      within(workspaceSidebar).queryByRole("navigation", {
        name: "Library navigation",
      }),
    ).toBeNull();
    const ownedTree = within(workspaceSidebar).getByRole("region", {
      name: "Owned by Me tree",
    });
    const sharedTree = within(workspaceSidebar).getByRole("region", {
      name: "Shared with me tree",
    });
    const meetingsTree = within(workspaceSidebar).getByRole("region", {
      name: "Meetings tree",
    });
    expect(ownedTree.compareDocumentPosition(sharedTree)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(sharedTree.compareDocumentPosition(meetingsTree)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(
      within(workspaceSidebar).queryByRole("region", { name: "Wiki tree" }),
    ).toBeNull();
    expect(
      screen.queryByRole("navigation", { name: "Library mobile navigation" }),
    ).toBeNull();
  });

  it.each(["wiki", "wiki/graph"])(
    "shows just the gate on disabled %s routes and restores the sidebar on enable",
    async (route) => {
      writeDisabledCoreModules("account", ["personal-knowledge"]);
      const router = createMemoryRouter(
        [
          {
            path: "/t/:tenantId/library",
            element: <LibraryLayout />,
            children: [
              {
                path: "wiki/*",
                element: (
                  <CoreModuleRouteGate moduleId="personal-knowledge">
                    <TestLibrarySurface>Wiki page</TestLibrarySurface>
                  </CoreModuleRouteGate>
                ),
              },
            ],
          },
        ],
        { initialEntries: [`/t/tenant-northstar/library/${route}`] },
      );
      render(
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={createTestTeamHubRuntime()}>
            <CoreModulesProvider accountId="account" initialOverride={{}}>
              <RouterProvider router={router} />
            </CoreModulesProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      expect(
        screen.getByTestId("core-module-gate-personal-knowledge"),
      ).toBeVisible();
      expect(screen.queryByRole("complementary", { hidden: true })).toBeNull();
      expect(screen.queryByTestId("expand-library-sidebar")).toBeNull();
      expect(screen.queryByRole("separator")).toBeNull();
      expect(screen.queryByText("Wiki page")).toBeNull();

      fireEvent.click(
        screen.getByRole("button", { name: "Enable Personal Wiki" }),
      );
      expect(
        await screen.findByRole("navigation", { name: "Wiki directory" }),
      ).toBeVisible();
      expect(screen.getByText("Wiki page")).toBeVisible();
    },
  );

  it("shows the persistent Wiki directory sidebar on Wiki routes", async () => {
    const runtime = createTestTeamHubRuntime();

    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId/library",
          element: <LibraryLayout />,
          children: [
            {
              path: "wiki/*",
              element: <TestLibrarySurface>Wiki page</TestLibrarySurface>,
            },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library/wiki/example"] },
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText("Wiki page")).toBeVisible();
    expect(document.getElementById("workspace-new-page-slot")).toBeNull();
    const wikiSidebar = screen.getByRole("complementary", {
      name: "Wiki sidebar",
    });
    expect(wikiSidebar).toBeVisible();
    expect(
      within(wikiSidebar).getByRole("navigation", { name: "Wiki directory" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Owned by Me tree" }),
    ).toBeNull();
  });

  it("keeps My pages shut when a Document opens the sidebar", async () => {
    renderWorkspace("/t/tenant-northstar/documents/document-plan");

    expect(
      await screen.findByRole("button", { name: "Expand Owned by Me" }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("opens one mobile dialog and closes it on Escape, dismissal, and navigation", async () => {
    const matchMediaSpy = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) =>
        createMediaQueryList(query, query === "(width < 40rem)"),
      );
    try {
      const { router } = renderWorkspace(
        "/t/tenant-northstar/documents/document-plan",
      );
      const opener = screen.getByRole("button", {
        name: translate(subpages.openLibraryPages),
      });
      expect(opener).toHaveAttribute("aria-expanded", "false");
      expect(
        screen.queryByRole("complementary", { name: "Library sidebar" }),
      ).toBeNull();

      fireEvent.click(opener);
      const dialog = screen.getByRole("dialog", {
        name: translate(subpages.libraryPagesTitle),
      });
      expect(opener).toHaveAttribute("aria-expanded", "true");
      expect(
        within(dialog).getByRole("complementary", { name: "Library sidebar" }),
      ).toBeVisible();
      expect(
        within(dialog).getAllByRole("button", {
          name: translate(subpages.closeLibraryPages),
        }),
      ).toHaveLength(1);
      const cancel = new Event("cancel", { cancelable: true });
      fireEvent(dialog, cancel);
      expect(cancel.defaultPrevented).toBe(true);
      expect(opener).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("dialog")).toBeNull();

      fireEvent.click(opener);
      fireEvent.click(
        screen.getByRole("button", {
          name: translate(subpages.closeLibraryPages),
        }),
      );
      expect(opener).toHaveAttribute("aria-expanded", "false");

      fireEvent.click(opener);
      fireEvent.click(screen.getByRole("link", { name: "Back to Library" }));
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(
          "/t/tenant-northstar/library",
        ),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(() =>
        router.navigate("/t/tenant-northstar/documents/document-plan"),
      );
      expect(
        screen.getByRole("button", {
          name: translate(subpages.openLibraryPages),
        }),
      ).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  it("closes the mobile drawer when switching Library views via a unified collection link", async () => {
    const matchMediaSpy = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) =>
        createMediaQueryList(query, query === "(width < 40rem)"),
      );
    try {
      const { router } = renderWorkspace("/t/tenant-northstar/library");
      const opener = screen.getByRole("button", {
        name: translate(subpages.openLibraryPages),
      });

      fireEvent.click(opener);
      const dialog = screen.getByRole("dialog", {
        name: translate(subpages.libraryPagesTitle),
      });
      fireEvent.click(
        within(dialog).getByRole("link", { name: "Shared with me" }),
      );
      await waitFor(() =>
        expect(router.state.location.search).toBe("?tab=shared"),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(opener).toHaveAttribute("aria-expanded", "false");
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  it("names the Library pages drawer in Chinese", async () => {
    await setLanguage("zh-CN");
    const matchMediaSpy = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) =>
        createMediaQueryList(query, query === "(width < 40rem)"),
      );
    try {
      renderWorkspace("/t/tenant-northstar/documents/document-plan");
      fireEvent.click(
        screen.getByRole("button", {
          name: translate(subpages.openLibraryPages),
        }),
      );
      expect(
        screen.getByRole("dialog", {
          name: zhCN.librarySubpages.libraryPagesTitle,
        }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", {
          name: zhCN.librarySubpages.closeLibraryPages,
        }),
      ).toBeVisible();
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  it("opens My pages to show where an opened Document of mine is kept", async () => {
    renderWorkspace("/t/tenant-northstar/documents/document-room-agent-flow");

    expect(
      await screen.findByRole("button", { name: "Collapse Owned by Me" }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  it("preserves the shared folder and meetings tab in Back to Library", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      () => ({
        items: [
          {
            created_at: "2026-08-26T10:00:00.000Z",
            id: "shared-folder-q3",
            name: "Q3 Specs",
            node_kind: "folder",
            sort_key: "shared-folder-q3",
            updated_at: "2026-08-26T10:00:00.000Z",
          },
          {
            created_at: "2026-08-26T10:00:00.000Z",
            document: {
              capabilities: {
                delete: false,
                duplicate: true,
                export: true,
                manage_access: false,
                move: true,
                share: false,
                write: false,
              },
              format: "markdown",
              id: "doc-shared-q3",
              owner: {
                display_name: "Maya Chen",
                id: "actor-maya",
                kind: "human",
                tenant_id: "tenant-northstar",
              },
              representation_format: "markdown",
              status: "active",
              title: "Q3 Spec.md",
              updated_at: "2026-08-26T10:00:00.000Z",
            },
            document_id: "doc-shared-q3",
            id: "shared-placement-q3",
            node_kind: "document",
            parent_id: "shared-folder-q3",
            sort_key: "doc-shared-q3",
            updated_at: "2026-08-26T10:00:00.000Z",
          },
        ],
      }),
    );

    const shared = renderWorkspace(
      "/t/tenant-northstar/documents/doc-shared-q3",
      runtime,
    );
    const sharedSidebar = screen.getByRole("complementary", {
      name: "Library sidebar",
    });
    await waitFor(() =>
      expect(
        within(sharedSidebar).getByRole("link", { name: "Back to Library" }),
      ).toHaveAttribute(
        "href",
        "/t/tenant-northstar/library?tab=shared&folder=shared-folder-q3",
      ),
    );
    shared.unmount();

    renderWorkspace("/t/tenant-northstar/library/meetings?entry=meeting-1");
    const meetingsSidebar = screen.getByRole("complementary", {
      name: "Library sidebar",
    });
    expect(
      within(meetingsSidebar).getByRole("link", { name: "Back to Library" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library?tab=meetings");
  });

  it("shows the desktop app the same Library as the browser", () => {
    const desktop = window as { lingerDesktop?: unknown };
    desktop.lingerDesktop = {};
    try {
      const home = renderWorkspace("/t/tenant-northstar/library");
      expect(screen.getByText("Workspace home")).toBeVisible();
      expect(
        screen.getByRole("complementary", { name: "Library sidebar" }),
      ).toBeVisible();
      home.unmount();

      renderWorkspace("/t/tenant-northstar/documents/document-plan");
      const sidebar = screen.getByRole("complementary", {
        name: "Library sidebar",
      });
      expect(
        within(sidebar).getByRole("link", { name: "Back to Library" }),
      ).toHaveAttribute("href", "/t/tenant-northstar/library");
      expect(
        within(sidebar).queryByRole("link", { name: "Overview" }),
      ).toBeNull();
      expect(
        screen.queryByRole("button", { name: /Library list$/ }),
      ).toBeNull();
    } finally {
      delete desktop.lingerDesktop;
    }
  });
});

function renderWorkspace(
  initialEntry: string,
  runtime = createTestTeamHubRuntime(),
) {
  const router = createMemoryRouter(
    [
      {
        children: [
          {
            element: <TestLibrarySurface>Workspace home</TestLibrarySurface>,
            path: "library",
          },
          {
            element: <TestLibrarySurface>Meeting page</TestLibrarySurface>,
            path: "library/meetings",
          },
          {
            element: <TestLibrarySurface>Document page</TestLibrarySurface>,
            path: "documents/:documentId",
          },
        ],
        element: <LibraryLayout />,
        path: "/t/:tenantId",
      },
    ],
    { initialEntries: [initialEntry] },
  );
  const view = render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...view, router };
}

function TestLibrarySurface({ children }: { children: string }) {
  const tree = useWorkspaceTree();
  return (
    <>
      <button
        aria-expanded={tree.open}
        onClick={() => tree.setOpen(true)}
        type="button"
      >
        {translate(subpages.openLibraryPages)}
      </button>
      <p>{children}</p>
    </>
  );
}
