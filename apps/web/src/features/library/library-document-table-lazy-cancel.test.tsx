import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDocumentTestRuntime } from "@/test/document-scenarios";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  LibraryDocumentsPage,
  setDocumentTableDialogLoaderForTest,
} from "./library-documents-page";

afterEach(() => {
  setDocumentTableDialogLoaderForTest(null);
  vi.clearAllMocks();
});

function renderPage(runtime: ReturnType<typeof createDocumentTestRuntime>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);
  const router = createMemoryRouter(
    [{ element: <LibraryDocumentsPage />, path: "/t/:tenantId/library" }],
    { initialEntries: ["/t/tenant-northstar/library"] },
  );
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("Library document table lazy loading", () => {
  it("keeps Escape cancellation after the dialog module resolves", async () => {
    let resolveDialog!: (module: {
      default: typeof DeferredDocumentTableDialog;
    }) => void;
    const dialogModule = new Promise<{
      default: typeof DeferredDocumentTableDialog;
    }>((nextResolve) => {
      resolveDialog = nextResolve;
    });
    setDocumentTableDialogLoaderForTest(() => dialogModule);
    const runtime = createDocumentTestRuntime();
    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Create in My pages" }),
    );
    const extract = await screen.findByRole("menuitem", {
      name: "Extract a table from files",
    });
    await waitFor(() => expect(extract).toBeEnabled());
    fireEvent.click(extract);

    await act(async () => {
      fireEvent.keyDown(
        screen.getByRole("button", { name: "Create in My pages" }),
        { key: "Escape" },
      );
    });
    resolveDialog({ default: DeferredDocumentTableDialog });
    await act(async () => {
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

function DeferredDocumentTableDialog({ onReady }: { onReady?: () => void }) {
  useEffect(() => onReady?.(), [onReady]);
  return <div role="dialog" aria-label="Document table" />;
}
