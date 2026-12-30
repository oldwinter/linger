import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import type { TeamHubApiPath } from "@/features/teamhub/teamhub-api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { MeetingTemplateManagerDialog } from "./meeting-template-manager-dialog";
import * as workspaceApi from "./meeting-workspace-api";

afterEach(() => {
  vi.restoreAllMocks();
});

async function openPreferences(method: "PUT" | "DELETE") {
  const runtime = createTestTeamHubRuntime();
  const client = new QueryClient();
  const path = "/v0/tenants/{tenantId}/me/meetings";
  const series = {
    calendar_series_id: "weekly-sync",
    template_id: "auto",
    length_mode: "standard",
  };
  let resolveRequest!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    resolveRequest = resolve;
  });
  const request = vi.fn(() => pending);
  runtime.server
    .on("GET", `${path}/templates` as TeamHubApiPath, () => ({
      items: ["auto", "review"].map((id) => ({
        id,
        slug: id,
        name: { en: id },
        is_builtin: true,
        sections: [],
      })),
      series_defaults: [series],
    }))
    .on("GET", `${path}/preferences` as TeamHubApiPath, () => ({
      default_template_id: "auto",
      default_length_mode: "standard",
    }))
    .on(
      method,
      `${path}/series-defaults/{calendarSeriesId}` as TeamHubApiPath,
      request,
    );

  const view = render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MeetingTemplateManagerDialog tenantId="tenant" onClose={vi.fn()} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(
    await screen.findByRole("tab", { name: "Meeting preferences" }),
  );
  const remove = await screen.findByRole("button", { name: "Remove override" });
  async function trigger() {
    if (method === "DELETE") return remove;
    fireEvent.click(within(remove.parentElement!).getByRole("combobox"));
    return screen.findByRole("option", { name: "review" });
  }
  return { ...view, client, request, resolveRequest, trigger };
}

it.each(["PUT", "DELETE"] as const)(
  "sends a single series %s for same-tick actions and allows retry after failure",
  async (method) => {
    const { request, resolveRequest, trigger } = await openPreferences(method);
    const action = await trigger();
    act(() => {
      action.click();
      action.click();
    });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    resolveRequest(teamHubErrorResponse(503, "MEMORY_UNAVAILABLE"));
    expect(await screen.findByRole("alert")).toBeVisible();
    request.mockResolvedValueOnce(Response.json({}));
    fireEvent.click(await trigger());
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).toBeNull();
  },
);

it.each(["PUT", "DELETE"] as const)(
  "ignores a series %s failure after closing the manager",
  async (method) => {
    const { request, resolveRequest, trigger, unmount, client } =
      await openPreferences(method);
    fireEvent.click(await trigger());
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    unmount();
    const formatError = vi.spyOn(workspaceApi, "formatMeetingWorkspaceError");
    resolveRequest(teamHubErrorResponse(503, "MEMORY_UNAVAILABLE"));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(formatError).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  },
);
