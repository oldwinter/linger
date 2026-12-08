import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { GlobalSearchDialog } from "./global-search-dialog";
import { resultTarget } from "./global-search-model";

afterEach(cleanup);

describe("GlobalSearch nil and partial payload guards (#621)", () => {
  it("survives null page fields and null message/room/owner hits without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/library/documents/search", () => ({
      items: [
        {
          id: "doc-missing-owner",
          tenant_id: "tenant-northstar",
          title: "Unowned Roadmap",
          kind: "native",
          updated_at: "2026-12-08T00:00:00Z",
          from: null,
          owner: null,
        },
      ],
      page: null,
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/messages/search", () => ({
      items: [
        { message: null, room: null },
        {
          message: {
            id: "msg-orphan",
            raw_message: "Orphan search hit",
            author: null,
            created_at: "2026-12-08T00:00:00Z",
          },
          room: null,
        },
      ],
      page: null,
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/rooms"]}>
            <GlobalSearchDialog
              onClose={() => {}}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Roadmap" } });

    expect(
      await screen.findByRole("option", { name: /Unowned Roadmap/ }),
    ).toBeVisible();
    expect(
      await screen.findByRole("option", { name: /Orphan search hit/ }),
    ).toBeVisible();
  });

  it("produces safe targets when message room, author, or document owner/from are missing", () => {
    const ctx = {
      directRoomIdByPeer: new Map<string, string>(),
      roomNames: new Map<string, string>(),
      tenantId: "tenant-northstar",
    };

    const msgTarget = resultTarget(
      {
        hit: {
          message: {
            author: undefined,
            created_at: undefined,
            id: "msg-1",
            raw_message: undefined,
          } as never,
          room: undefined as never,
        },
        id: "msg-1",
        kind: "message",
      },
      ctx,
    );
    expect(msgTarget).toMatchObject({
      id: "msg-1",
      kind: "message",
      path: "/t/tenant-northstar/rooms",
      roomLabel: "",
      text: "",
    });

    const docTarget = resultTarget(
      {
        document: {
          id: "doc-1",
          title: "Spec",
          kind: "native",
          from: null as never,
          owner: undefined as never,
          updated_at: "2026-12-08T00:00:00Z",
        } as never,
        id: "doc-1",
        kind: "document",
      },
      ctx,
    );
    expect(docTarget).toMatchObject({
      id: "doc-1",
      kind: "document",
      ownerName: "",
    });
  });
});
