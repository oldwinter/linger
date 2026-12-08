// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  acceptRoomUpdates,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { RoomSettingsPanel } from "./room-settings-panel";

describe("RoomSettingsPanel inline rename", () => {
  it("ignores Enter and Escape during IME composition and commits only on real Enter", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomUpdates(runtime);
    const patchSpy = vi.fn(({ body }: { body: unknown }) => ({
      ...runtime.seed.rooms.find((room) => room.id === "room-all")!,
      name:
        typeof body === "object" &&
        body !== null &&
        "name" in body &&
        typeof (body as { name?: unknown }).name === "string"
          ? (body as { name: string }).name
          : "all",
    }));
    runtime.server.on("PATCH", "/v0/rooms/{roomId}", patchSpy);

    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomSettingsPanel roomId="room-all" tenantId="tenant-northstar" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Rename all" }));
    const input = screen.getByRole("textbox", { name: "Name" });
    input.focus();
    fireEvent.change(input, { target: { value: "ceshi_pinyin" } });

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, {
      key: "Enter",
      isComposing: false,
      keyCode: 229,
    });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, {
      key: "Escape",
      isComposing: false,
      keyCode: 229,
    });

    expect(patchSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(
      "ceshi_pinyin",
    );

    // Committing after IME finishes submits the updated Room name.
    fireEvent.change(input, { target: { value: "Release Room" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledOnce();
    });
    expect(
      await screen.findByRole("button", { name: "Rename Release Room" }),
    ).toBeVisible();
  });

  it("stops Escape propagation on cancel and ignores blur during IME composition (#631)", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomUpdates(runtime);
    const patchSpy = vi.fn();
    runtime.server.on("PATCH", "/v0/rooms/{roomId}", patchSpy);
    const parentKeyDown = vi.fn();
    document.addEventListener("keydown", parentKeyDown);

    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSettingsPanel roomId="room-all" tenantId="tenant-northstar" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      fireEvent.click(
        await screen.findByRole("button", { name: "Rename all" }),
      );
      const input = screen.getByRole("textbox", { name: "Name" });
      input.focus();
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "ceshi" } });
      fireEvent.blur(input);
      expect(patchSpy).not.toHaveBeenCalled();

      fireEvent.compositionEnd(input);
      fireEvent.keyDown(input, { key: "Escape" });

      expect(parentKeyDown).not.toHaveBeenCalled();
      expect(
        await screen.findByRole("button", { name: "Rename all" }),
      ).toBeVisible();
    } finally {
      document.removeEventListener("keydown", parentKeyDown);
    }
  });
});
