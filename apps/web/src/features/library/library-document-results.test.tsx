import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubError } from "@/features/teamhub/teamhub-client";

import {
  formatLibraryLoadError,
  LibraryDocumentResults,
  RecentDocumentCards,
} from "./library-document-results";

describe("LibraryDocumentResults & RecentDocumentCards error hygiene", () => {
  it("hides raw JavaScript runtime errors behind localized fallback copy and exposes a Retry button", () => {
    const onRetry = vi.fn();
    const rawError = new TypeError(
      "Cannot read properties of undefined (reading 'items')",
    );
    const queryClient = new QueryClient();

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <LibraryDocumentResults
            activeView={{ empty: "No files", label: "My pages" }}
            documentActions={() => ({
              canUseVersion: false,
              onCopyLink: vi.fn(),
              onDelete: vi.fn(),
              onDuplicate: vi.fn(),
              onExport: vi.fn(),
            })}
            documents={[]}
            error={rawError}
            folders={[]}
            onCopy={vi.fn()}
            onOpenFolder={vi.fn()}
            onRetry={onRetry}
            pending={false}
            pendingUploads={[]}
            section="my-documents"
            tenantId="tenant-1"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Document list is unavailable.");
    expect(alert).not.toHaveTextContent("TypeError");
    expect(alert).not.toHaveTextContent("Cannot read properties");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("hides raw runtime errors in RecentDocumentCards and keeps intentional TeamHubError messages", () => {
    const onRetry = vi.fn();
    const rawError = new Error("Failed to fetch");

    const { rerender } = render(
      <MemoryRouter>
        <RecentDocumentCards
          documents={[]}
          error={rawError}
          onRetry={onRetry}
          pending={false}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Recent documents are unavailable.");
    expect(alert).not.toHaveTextContent("Failed to fetch");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();

    const teamHubErr = new TeamHubError({
      code: "INTERNAL",
      message: "Recent is unavailable.",
      status: 500,
    });
    expect(
      formatLibraryLoadError(teamHubErr, "Recent documents are unavailable."),
    ).toBe("Recent is unavailable.");

    rerender(
      <MemoryRouter>
        <RecentDocumentCards
          documents={[]}
          error={teamHubErr}
          pending={false}
          tenantId="tenant-1"
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Recent is unavailable.",
    );
  });
});
