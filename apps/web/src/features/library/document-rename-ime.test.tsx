import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocumentTreeSummary } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { useDocumentRename } from "./use-document-rename";

function RenameHarness({
  doc,
  tenantId,
}: {
  doc: TeamHubDocumentTreeSummary;
  tenantId: string;
}) {
  const { beginRename, dialog } = useDocumentRename(tenantId);
  return (
    <>
      <button onClick={() => beginRename(doc)} type="button">
        Open rename
      </button>
      {dialog}
    </>
  );
}

describe("useDocumentRename IME Enter guard (#1768)", () => {
  afterEach(() => {
    cleanup();
  });

  it("prevents form submission on Enter during IME composition (isComposing and keyCode 229)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const patchSpy = vi.fn(() => ({ id: "doc-1", title: "Renamed.pdf" }));
    runtime.server.on("PATCH", "/v0/documents/{documentId}", patchSpy);

    const doc: TeamHubDocumentTreeSummary = {
      can_edit_native_content: false,
      capabilities: {
        comment: true,
        delete: true,
        duplicate: true,
        export: true,
        manage: true,
        read: true,
        use_as_context: true,
        write: true,
      },
      format: "pdf",
      id: "doc-1",
      owner: {
        display_name: "Owner",
        id: "actor-owner",
        kind: "human",
        tenant_id: tenantId,
      },
      representation_format: "pdf",
      status: "active",
      title: "Report.pdf",
      updated_at: "2026-12-10T00:00:00Z",
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RenameHarness doc={doc} tenantId={tenantId} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open rename" }));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Draft.pdf" } });

    const composingEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    Object.defineProperty(composingEnter, "isComposing", { value: true });
    input.dispatchEvent(composingEnter);
    expect(composingEnter.defaultPrevented).toBe(true);
    expect(patchSpy).not.toHaveBeenCalled();

    const keyCode229Enter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      keyCode: 229,
    });
    input.dispatchEvent(keyCode229Enter);
    expect(keyCode229Enter.defaultPrevented).toBe(true);
    expect(patchSpy).not.toHaveBeenCalled();
  });
});
