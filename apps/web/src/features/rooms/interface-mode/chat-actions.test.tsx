import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  localModel,
  macView,
  modelView,
} from "@/features/local-models/local-models-test-support";
import { roomRoutinesQueryKey } from "@/features/rooms/room-queries";
import {
  installRoutineComputer,
  submitWhenReady,
} from "@/features/rooms/task-sidebar/routine-preflight-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type { TestRouteHandler } from "@/test/teamhub-test-server";
import { MeetingRoutine } from "./meeting-routine";
import { ModelSetup } from "./model-setup";

function mount(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  child: ReactNode,
) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>{child}</TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => localStorage.clear());

describe("Chat actions", () => {
  it.each([true, false])(
    "reports only known model requirements (available=%s) and leaves setup to the owner",
    async (available) => {
      const runtime = createTestTeamHubRuntime();
      const candidate = localModel({
        id: "small",
        name: "Small",
        fit: "unified",
        pool: "unified",
      });
      const view = macView({ available, models: [modelView(candidate)] });
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
        () => view,
      );
      mount(
        runtime,
        <ModelSetup
          tenantId="t"
          computerId="computer-mac"
          computer="Mac Studio"
        />,
      );
      expect(
        await screen.findByText(
          available
            ? /Download 10 GB .*10 GB on disk and 12 GB in memory/
            : /disk requirements are unknown/,
        ),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Set up a local model" }),
      ).toBeEnabled();
      expect(
        screen.getByRole("button", { name: "Connect an existing model" }),
      ).toBeEnabled();
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it("confirms the cadence, source and destination before saving and preserves saved instructions on cancel and restart", async () => {
    const runtime = createTestTeamHubRuntime();
    installRoutineComputer(runtime, "agent");
    const saved = {
      id: "weekly",
      room_id: "room",
      mention_actor_id: "agent",
      created_by_actor_id: "actor",
      instruction: "The server's saved instruction",
      name: "Meeting tasks",
      cadence: {
        kind: "weekly",
        weekdays: ["friday"],
        hour: 17,
        minute: 0,
        timezone: "UTC",
      },
      enabled: true,
      revision: 1,
      created_at: "2026-09-21T00:00:00Z",
      updated_at: "2026-09-21T00:00:00Z",
    };
    const create = vi.fn<TestRouteHandler>(() =>
      Response.json(saved, { status: 201 }),
    );
    const patch = vi.fn<TestRouteHandler>();
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/routines", () => ({ items: [saved] }))
      .on("POST", "/v0/rooms/{roomId}/routines", create)
      .on("PATCH", "/v0/routines/{routineId}", patch);
    const component = (accountId: string) => (
      <MeetingRoutine
        accountId={accountId}
        roomId="room"
        roomName="Project room"
        tenantId="t"
        agent={{
          id: "agent",
          kind: "agent",
          display_name: "Agent",
          tenant_id: "t",
        }}
      />
    );
    const first = mount(runtime, component("account"));
    fireEvent.click(
      screen.getByRole("button", { name: "Set as an Automation" }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Summarize meeting tasks" }),
    );
    expect(
      await screen.findByText(/past week.*Results go to Project room/),
    ).toBeVisible();
    expect(
      screen.getByLabelText<HTMLTextAreaElement>("Instruction").value,
    ).toContain("Only use messages from this chat.");
    expect(create).not.toHaveBeenCalled();
    await submitWhenReady(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText(/Meeting tasks/)).toBeVisible();
    expect(create.mock.calls[0]?.[0].body).toMatchObject({
      cadence: { kind: "weekly", hour: 17, minute: 0, weekdays: ["friday"] },
      mention_actor_id: "agent",
    });
    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    fireEvent.change(await screen.findByLabelText("Instruction"), {
      target: { value: "Unsaved draft" },
    });
    fireEvent(
      screen.getByRole("dialog"),
      new Event("cancel", { cancelable: true }),
    );
    expect(screen.queryByLabelText("Instruction")).toBeNull();
    expect(patch).not.toHaveBeenCalled();
    first.unmount();
    const other = mount(runtime, component("other"));
    expect(
      screen.getByRole("button", { name: "Set as an Automation" }),
    ).toBeVisible();
    other.unmount();
    mount(runtime, component("account"));
    fireEvent.click(await screen.findByRole("button", { name: "Manage" }));
    expect(await screen.findByLabelText("Instruction")).toHaveValue(
      saved.instruction,
    );
    expect(create).toHaveBeenCalledOnce();
  });

  it("does not throw when the room routines cache holds a non-paged payload while disabled", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Simulate a legacy or foreign writer leaving a raw array under the shared key.
    queryClient.setQueryData(roomRoutinesQueryKey("t", "room"), []);

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MeetingRoutine
            accountId="account"
            roomId="room"
            roomName="Another Me"
            tenantId="t"
            agent={{
              id: "agent",
              kind: "agent",
              display_name: "Linger",
              tenant_id: "t",
            }}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.getByRole("button", { name: "Set as an Automation" }),
    ).toBeVisible();
  });
});
