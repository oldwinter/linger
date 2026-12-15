import { QueryClientProvider } from "@tanstack/react-query";
import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { roomSettingsMessages as m } from "../room-settings.messages";
import { RoomCreateMembers } from "./room-create-members";

describe("RoomCreateMembers", () => {
  it("sizes the choose-existing Plus control at 32px", () => {
    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomCreateMembers
            disabled={false}
            onChange={() => {}}
            selected={[]}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const plus = screen.getByRole("button", {
      name: translate(m.chooseExisting),
    });
    expect(plus).toHaveClass(
      "size-8",
      "focus-visible:outline-2",
      "focus-visible:outline-app-focus",
    );
    expect(plus).not.toHaveClass("size-7");
  });

  it("ignores Enter in the member search input while an IME composition is active", () => {
    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomCreateMembers
            disabled={false}
            onChange={() => {}}
            selected={[]}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.chooseExisting) }),
    );
    const search = screen.getByLabelText(translate(m.searchMembers));

    const composingEnter = createEvent.keyDown(search, {
      isComposing: true,
      key: "Enter",
    });
    fireEvent(search, composingEnter);
    expect(composingEnter.defaultPrevented).toBe(false);

    const keyCode229Enter = createEvent.keyDown(search, {
      key: "Enter",
      keyCode: 229,
    });
    fireEvent(search, keyCode229Enter);
    expect(keyCode229Enter.defaultPrevented).toBe(false);

    const normalEnter = createEvent.keyDown(search, { key: "Enter" });
    fireEvent(search, normalEnter);
    expect(normalEnter.defaultPrevented).toBe(true);
  });

  it("ignores Escape on the member picker dialog while an IME composition is active (#1444)", () => {
    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomCreateMembers
            disabled={false}
            onChange={() => {}}
            selected={[]}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.chooseExisting) }),
    );
    const dialog = screen.getByRole("dialog", {
      name: translate(m.chooseMembers),
    });
    const search = screen.getByLabelText(translate(m.searchMembers));

    const composingEsc = createEvent.keyDown(search, {
      isComposing: true,
      key: "Escape",
    });
    fireEvent(search, composingEsc);
    expect(composingEsc.defaultPrevented).toBe(false);
    expect(dialog).toBeInTheDocument();

    const keyCode229Esc = createEvent.keyDown(search, {
      key: "Escape",
      keyCode: 229,
    });
    fireEvent(search, keyCode229Esc);
    expect(keyCode229Esc.defaultPrevented).toBe(false);
    expect(dialog).toBeInTheDocument();

    fireEvent.keyDown(search, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: translate(m.chooseMembers) }),
    ).toBeNull();
  });
});
