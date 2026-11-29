import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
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
});
