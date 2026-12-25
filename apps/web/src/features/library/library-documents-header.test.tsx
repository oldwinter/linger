import { render, screen } from "@testing-library/react";
import { createRef } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { LibraryDocumentsHeader } from "./library-documents-header";

describe("LibraryDocumentsHeader", () => {
  it("aligns header actions left on mobile and pushes them right on sm+ viewports", () => {
    const importRef = createRef<HTMLInputElement>();
    const router = createMemoryRouter(
      [
        {
          element: (
            <LibraryDocumentsHeader
              createBusy={false}
              importRef={importRef}
              onCreateDocument={vi.fn()}
              onImport={vi.fn()}
              onImportPick={vi.fn()}
              onNewFolder={vi.fn()}
              onOpenTrash={vi.fn()}
              onUploadFolder={vi.fn()}
              trashCount={2}
            />
          ),
          path: "/t/:tenantId/library",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library"] },
    );

    render(<RouterProvider router={router} />);

    const actions = screen.getByTestId("library-documents-header-actions");
    expect(actions).toHaveClass(
      "justify-start",
      "sm:ml-auto",
      "sm:justify-end",
    );
    expect(actions).not.toHaveClass("ml-auto");
    expect(actions).not.toHaveClass("justify-end");
  });
});
