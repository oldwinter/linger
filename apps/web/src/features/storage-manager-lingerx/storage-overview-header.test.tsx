import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";

import { StorageOverviewHeader } from "./storage-overview-header";

afterEach(cleanup);

function makeInterfaceContextValue(simple: boolean) {
  return {
    simple,
    mode: simple ? ("simple" as const) : ("expert" as const),
    choose: vi.fn(),
    ComposerTools: () => null,
    rooms: [],
    pending: 0,
    busy: false,
    openSearch: vi.fn(),
    openActions: vi.fn(),
    openSettings: vi.fn(),
    createRoom: vi.fn(),
    direct: false,
    inChat: false,
  } as unknown as NonNullable<React.ContextType<typeof InterfaceContext>>;
}

function renderHeader(simple: boolean) {
  return render(
    <MemoryRouter>
      <InterfaceContext.Provider value={makeInterfaceContextValue(simple)}>
        <StorageOverviewHeader
          isDesktopAvailable={false}
          isRefreshing={false}
          mode="expert"
          onChangeMode={vi.fn()}
          onRefresh={vi.fn()}
          onSelectSegment={vi.fn()}
          tenantId="tenant-1"
          tenantSummary={{
            active_documents_count: 10,
            active_logical_bytes: 1024 * 1024,
            active_unique_bytes: 1024 * 1024,
            trash_documents_count: 0,
            trash_logical_bytes: 0,
            trash_reclaimable_bytes: 0,
            trash_snapshot_token: "snap_v1",
            owned: {
              unique_bytes: 1024 * 1024,
              logical_bytes: 1024 * 1024,
              documents_count: 10,
            },
            shared: { unique_bytes: 0, logical_bytes: 0, documents_count: 0 },
            top_large_documents: [],
            by_owner: [],
            database_size_bytes: 512 * 1024,
          }}
        />
      </InterfaceContext.Provider>
    </MemoryRouter>,
  );
}

describe("StorageOverviewHeader Everyday declutter", () => {
  it("hides the nested Simple/Expert segmented toggle in Everyday Mode", () => {
    renderHeader(true);
    expect(screen.queryByTestId("storage-mode-simple")).toBeNull();
    expect(screen.queryByTestId("storage-mode-expert")).toBeNull();
  });

  it("preserves the Simple/Expert segmented toggle in Engineering Mode", () => {
    renderHeader(false);
    expect(screen.getByTestId("storage-mode-simple")).toBeVisible();
    expect(screen.getByTestId("storage-mode-expert")).toBeVisible();
  });
});
