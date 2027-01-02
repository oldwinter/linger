// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubRoomPage,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { PinnedMessagesControl } from "./chat/message-pins/pinned-messages-control";
import { RoomArchivedBanner } from "./room-archived-banner";
import { RoomDeleteDialog } from "./room-delete-dialog";
import { tenantRoomsQueryKey } from "./room-queries";
import { RoomSettingsPanel } from "./room-settings-panel";
import { RestartResumeButton } from "./runtime-status/restart-resume-button";
import { applyRoomArchiveResult } from "./use-room-archive";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const longUnbrokenName =
  "VeryLongUnbrokenRoomNameWithoutSpacesToVerifyMobile390WrappingBehaviorWithoutOverflowingModalBounds";

describe("Room delete/pin mobile overflow (#1244) and lifecycle concurrency locks (#1243)", () => {
  it("applies overflow-wrap:anywhere in globals.css, RoomDeleteDialog room name, and PinnedMessagesControl text", async () => {
    const globalsCss = readFileSync(
      path.resolve(import.meta.dirname, "../../app/globals.css"),
      "utf8",
    );
    expect(globalsCss).toMatch(
      /\.app-dialog-description\s*\{[^}]*overflow-wrap:\s*anywhere;/s,
    );

    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const room = runtime.seed.rooms[0]!;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const longPinBody =
      "UnbrokenPinnedMessagePayloadWithoutSpacesThatPreviouslyClippedAndOverflowedByOver1600PixelsOnMobileViewports";
    runtime.server.on("GET", "/v0/rooms/{roomId}/pins", () => ({
      items: [
        {
          pinned_at: "2026-12-15T00:00:00Z",
          pinned_by: runtime.seed.identity.actors[0]!,
          message: {
            id: "msg-pin-long",
            room_id: room.id,
            tenant_id: tenantId,
            author: runtime.seed.identity.actors[0]!,
            raw_message: longPinBody,
            created_at: "2026-12-15T00:00:00Z",
          },
        },
      ],
    }));

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${tenantId}/rooms/${room.id}/chat`]}
          >
            <Routes>
              <Route
                element={
                  <>
                    <RoomDeleteDialog
                      onClose={vi.fn()}
                      room={{ ...room, name: longUnbrokenName }}
                      tenantId={tenantId}
                    />
                    <PinnedMessagesControl
                      onJump={vi.fn()}
                      roomId={room.id}
                      roomName={room.name}
                      tenantId={tenantId}
                    />
                  </>
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const strongName = screen.getByText(longUnbrokenName);
    expect(strongName.tagName).toBe("STRONG");
    expect(strongName).toHaveClass("[overflow-wrap:anywhere]");

    fireEvent.click(screen.getByRole("button", { name: "Pinned messages" }));
    const pinnedText = await screen.findByText(longPinBody);
    expect(pinnedText.closest("p")).toHaveClass(
      "line-clamp-2",
      "[overflow-wrap:anywhere]",
    );
  });

  it("deduplicates same-frame double-clicks on Delete Room, Archive Instead, and survives null room list items", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const room = runtime.seed.rooms.find((r) => r.kind === "room")!;

    const deleteDeferred = createDeferred<void>();
    const deleteSpy = vi.fn(() => deleteDeferred.promise);
    const archiveDeferred = createDeferred<TeamHubRoom>();
    const archiveSpy = vi.fn(() => archiveDeferred.promise);

    runtime.server.on("DELETE", "/v0/rooms/{roomId}", () => deleteSpy());
    runtime.server.on("PUT", "/v0/rooms/{roomId}/archive", () => archiveSpy());

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Seed cache with Go-style items: null to confirm null-safe cache updater.
    queryClient.setQueryData<TeamHubRoomPage>(tenantRoomsQueryKey(tenantId), {
      items: null as unknown as TeamHubRoomPage["items"],
      page: { has_more: false },
    });

    const onClose = vi.fn();
    const deleteView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${tenantId}/rooms/${room.id}/chat`]}
          >
            <Routes>
              <Route
                element={
                  <RoomDeleteDialog
                    navigateOnDelete={false}
                    onClose={onClose}
                    room={room}
                    tenantId={tenantId}
                  />
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const deleteBtn = screen.getByRole("button", { name: "Delete Room" });
    const archiveInsteadBtn = screen.getByRole("button", {
      name: "Archive instead",
    });
    await waitFor(() => expect(deleteBtn).toBeEnabled());

    // Double-clicking Delete Room and clicking Archive Instead in the same frame sends only 1 DELETE.
    fireEvent.click(deleteBtn);
    fireEvent.click(deleteBtn);
    fireEvent.click(archiveInsteadBtn);

    await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1));
    expect(archiveSpy).toHaveBeenCalledTimes(0);

    deleteDeferred.resolve();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    deleteView.unmount();

    // Verify applyRoomArchiveResult also survives items: null cleanly.
    queryClient.setQueryData<TeamHubRoomPage>(tenantRoomsQueryKey(tenantId), {
      items: null as unknown as TeamHubRoomPage["items"],
      page: { has_more: false },
    });
    await expect(
      applyRoomArchiveResult(queryClient, tenantId, {
        ...room,
        archived_at: "2026-12-15T00:00:00Z",
      }),
    ).resolves.toBeUndefined();
  });

  it("deduplicates same-frame double-clicks on RoomSettingsPanel Archive, RoomArchivedBanner Restore, Unpin, and RestartResumeButton", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const room = runtime.seed.rooms.find((r) => r.kind === "room")!;

    const archiveDeferred = createDeferred<TeamHubRoom>();
    const archiveSpy = vi.fn(() => archiveDeferred.promise);
    const unpinDeferred = createDeferred<void>();
    const unpinSpy = vi.fn(() => unpinDeferred.promise);

    runtime.server.on("PUT", "/v0/rooms/{roomId}/archive", () => archiveSpy());
    runtime.server.on("GET", "/v0/rooms/{roomId}/pins", () => ({
      items: [
        {
          pinned_at: "2026-12-15T00:00:00Z",
          pinned_by: runtime.seed.identity.actors[0]!,
          message: {
            id: "msg-pin-1",
            room_id: room.id,
            tenant_id: tenantId,
            author: runtime.seed.identity.actors[0]!,
            raw_message: "Pinned message",
            created_at: "2026-12-15T00:00:00Z",
          },
        },
      ],
    }));
    runtime.server.on(
      "DELETE",
      "/v0/rooms/{roomId}/messages/{messageId}/pin",
      () => unpinSpy(),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // 1. RoomSettingsPanel Archive double-click
    const settingsView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomSettingsPanel roomId={room.id} tenantId={tenantId} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const archiveBtn = await screen.findByRole("button", {
      name: "Archive Room",
    });
    fireEvent.click(archiveBtn);
    fireEvent.click(archiveBtn);
    await waitFor(() => expect(archiveSpy).toHaveBeenCalledTimes(1));
    archiveDeferred.resolve({ ...room, archived_at: "2026-12-15T00:00:00Z" });
    await waitFor(() => expect(archiveSpy).toHaveBeenCalledTimes(1));
    settingsView.unmount();

    // 2. RoomArchivedBanner Restore double-click
    const restoreDeferred = createDeferred<TeamHubRoom>();
    const restoreSpy = vi.fn(() => restoreDeferred.promise);
    runtime.server.on("PUT", "/v0/rooms/{roomId}/archive", () => restoreSpy());

    const bannerView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomArchivedBanner
            owner
            room={{ ...room, archived_at: "2026-12-15T00:00:00Z" }}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const restoreBtn = screen.getByRole("button", { name: "Restore Room" });
    fireEvent.click(restoreBtn);
    fireEvent.click(restoreBtn);
    await waitFor(() => expect(restoreSpy).toHaveBeenCalledTimes(1));
    restoreDeferred.resolve({ ...room, archived_at: undefined });
    await waitFor(() => expect(restoreSpy).toHaveBeenCalledTimes(1));
    bannerView.unmount();

    // 3. PinnedMessagesControl Unpin double-click
    const pinView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <PinnedMessagesControl
            onJump={vi.fn()}
            roomId={room.id}
            roomName={room.name}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Pinned messages" }));
    const unpinBtn = await screen.findByRole("button", { name: /^Unpin/i });
    fireEvent.click(unpinBtn);
    fireEvent.click(unpinBtn);
    await waitFor(() => expect(unpinSpy).toHaveBeenCalledTimes(1));
    unpinDeferred.resolve();
    await waitFor(() => expect(unpinSpy).toHaveBeenCalledTimes(1));
    pinView.unmount();

    // 4. RestartResumeButton double-click
    const resumeDeferred = createDeferred<{
      status: "resumed";
      run_id: string;
    }>();
    const resumeSpy = vi.fn(() => resumeDeferred.promise);

    render(
      <QueryClientProvider client={queryClient}>
        <RestartResumeButton
          controlKey="agent-1"
          name="Planner"
          resume={resumeSpy as never}
          runId="run-interrupted-1"
          scopeKey={[tenantId, room.id]}
        />
      </QueryClientProvider>,
    );

    const resumeBtn = screen.getByTestId("restart-resume-button");
    fireEvent.click(resumeBtn);
    fireEvent.click(resumeBtn);
    await waitFor(() => expect(resumeSpy).toHaveBeenCalledTimes(1));
    resumeDeferred.resolve({ status: "resumed", run_id: "run-resumed-1" });
    await waitFor(() => expect(resumeSpy).toHaveBeenCalledTimes(1));
  });
});
