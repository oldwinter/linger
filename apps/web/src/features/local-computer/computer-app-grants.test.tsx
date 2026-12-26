import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import { ComputerAppGrants } from "./computer-app-grants";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("lists Allowed Desktop Apps and revokes a grant", async () => {
  let grants = [
    {
      agent_actor_id: "actor_nova",
      agent_display_name: "Nova",
      app_name: "Safari",
      bundle_id: "com.apple.Safari",
      computer_id: "computer_1",
      created_at: "2026-11-28T03:00:00Z",
      id: "grant_1",
    },
  ];
  const revoked: string[] = [];
  const client = {
    api: {
      GET: vi.fn(async () => ({
        data: { items: grants },
        response: new Response(null, { status: 200 }),
      })),
      DELETE: vi.fn(
        async (
          _path: string,
          init: { params: { path: { grantId: string } } },
        ) => {
          revoked.push(init.params.path.grantId);
          grants = grants.filter(
            (item) => item.id !== init.params.path.grantId,
          );
          return {
            data: undefined,
            response: new Response(null, { status: 204 }),
          };
        },
      ),
    },
  };
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={{ client } as never}>
        <ComputerAppGrants computerId="computer_1" tenantId="tenant_1" />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  expect(await screen.findByText("Allowed Desktop Apps")).toBeVisible();
  expect(await screen.findByText("Safari")).toBeVisible();
  expect(screen.getByText("Nova · com.apple.Safari")).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));

  // First click opens confirmation dialog without firing DELETE.
  const cancelDialog = await screen.findByRole("dialog", {
    name: "Revoke access for “Safari”?",
  });
  expect(revoked).toEqual([]);
  fireEvent.click(within(cancelDialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(revoked).toEqual([]);

  // Re-open and confirm to execute DELETE.
  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  const confirmDialog = await screen.findByRole("dialog", {
    name: "Revoke access for “Safari”?",
  });
  fireEvent.click(
    within(confirmDialog).getByRole("button", { name: "Revoke access" }),
  );

  await waitFor(() => {
    expect(revoked).toEqual(["grant_1"]);
  });
  // With nothing granted the section is left out of Access.
  await waitFor(() =>
    expect(screen.queryByText("Allowed Desktop Apps")).not.toBeInTheDocument(),
  );
});

it("renders an error state with Retry on load failure", async () => {
  let attempt = 0;
  const client = {
    api: {
      GET: vi.fn(async () => {
        attempt++;
        if (attempt === 1) {
          return {
            error: {
              error: {
                code: "DEPENDENCY_UNAVAILABLE",
                message: "unavailable",
                request_id: "req_1",
              },
            },
            response: new Response(null, { status: 503 }),
          };
        }
        return {
          data: {
            items: [
              {
                agent_actor_id: "actor_nova",
                agent_display_name: "Nova",
                app_name: "Notes",
                bundle_id: "com.apple.Notes",
                computer_id: "computer_1",
                created_at: "2026-11-28T03:00:00Z",
                id: "grant_2",
              },
            ],
          },
          response: new Response(null, { status: 200 }),
        };
      }),
      DELETE: vi.fn(),
    },
  };
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={{ client } as never}>
        <ComputerAppGrants computerId="computer_1" tenantId="tenant_1" />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  expect(
    await screen.findByText("Could not load allowed desktop apps."),
  ).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));

  expect(await screen.findByText("Notes")).toBeVisible();
  expect(screen.getByText("Nova · com.apple.Notes")).toBeVisible();
});

it("blocks same-tick double-clicks on Revoke access and releases the lock after success and error", async () => {
  let grants = [
    {
      agent_actor_id: "actor_nova",
      agent_display_name: "Nova",
      app_name: "Sandbox Notes",
      bundle_id: "com.example.SandboxNotes",
      computer_id: "computer_1",
      created_at: "2026-11-28T03:00:00Z",
      id: "grant_1",
    },
    {
      agent_actor_id: "actor_nova",
      agent_display_name: "Nova",
      app_name: "Safari",
      bundle_id: "com.apple.Safari",
      computer_id: "computer_1",
      created_at: "2026-11-28T03:05:00Z",
      id: "grant_2",
    },
  ];
  let resolveFirstDelete!: (value: {
    data: undefined;
    response: Response;
  }) => void;
  let rejectSecondDelete!: (error: Error) => void;
  let deleteCalls = 0;

  const client = {
    api: {
      GET: vi.fn(async () => ({
        data: { items: grants },
        response: new Response(null, { status: 200 }),
      })),
      DELETE: vi.fn(
        (_path: string, init: { params: { path: { grantId: string } } }) => {
          deleteCalls += 1;
          const grantId = init.params.path.grantId;
          if (deleteCalls === 1) {
            return new Promise<{ data: undefined; response: Response }>(
              (resolve) => {
                resolveFirstDelete = (result) => {
                  grants = grants.filter((item) => item.id !== grantId);
                  resolve(result);
                };
              },
            );
          }
          if (deleteCalls === 2) {
            return new Promise<{ data: undefined; response: Response }>(
              (_resolve, reject) => {
                rejectSecondDelete = reject;
              },
            );
          }
          if (deleteCalls === 3) {
            throw new Error("sync revoke failure");
          }
          grants = grants.filter((item) => item.id !== grantId);
          return Promise.resolve({
            data: undefined,
            response: new Response(null, { status: 204 }),
          });
        },
      ),
    },
  };
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={{ client } as never}>
        <ComputerAppGrants computerId="computer_1" tenantId="tenant_1" />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  expect(await screen.findByText("Sandbox Notes")).toBeVisible();
  expect(screen.getByText("Safari")).toBeVisible();

  // Open confirm dialog for Sandbox Notes and double-click Revoke access in the same tick.
  fireEvent.click(screen.getAllByRole("button", { name: "Revoke" })[0]!);
  const firstDialog = await screen.findByRole("dialog", {
    name: "Revoke access for “Sandbox Notes”?",
  });
  const firstConfirm = within(firstDialog).getByRole("button", {
    name: "Revoke access",
  });
  await act(async () => {
    firstConfirm.click();
    firstConfirm.click();
  });
  await waitFor(() => {
    expect(client.api.DELETE).toHaveBeenCalledTimes(1);
  });

  resolveFirstDelete({
    data: undefined,
    response: new Response(null, { status: 204 }),
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() =>
    expect(screen.queryByText("Sandbox Notes")).not.toBeInTheDocument(),
  );

  // Open confirm dialog for Safari -> first attempt rejects, lock releases, retry throws sync, lock releases, final retry succeeds.
  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  const secondDialog = await screen.findByRole("dialog", {
    name: "Revoke access for “Safari”?",
  });
  const secondConfirm = within(secondDialog).getByRole("button", {
    name: "Revoke access",
  });

  await act(async () => {
    secondConfirm.click();
    secondConfirm.click();
  });
  await waitFor(() => {
    expect(client.api.DELETE).toHaveBeenCalledTimes(2);
  });

  rejectSecondDelete(new Error("network down"));
  expect(
    await within(secondDialog).findByText(
      "Could not revoke app access. Try again.",
    ),
  ).toBeVisible();
  await waitFor(() => expect(secondConfirm).toBeEnabled());

  // Cancel, reopen, trigger sync throw, then retry and succeed.
  fireEvent.click(within(secondDialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  const reopenedDialog = await screen.findByRole("dialog", {
    name: "Revoke access for “Safari”?",
  });
  const reopenedConfirm = within(reopenedDialog).getByRole("button", {
    name: "Revoke access",
  });
  fireEvent.click(reopenedConfirm);
  expect(
    await within(reopenedDialog).findByText(
      "Could not revoke app access. Try again.",
    ),
  ).toBeVisible();
  await waitFor(() => expect(reopenedConfirm).toBeEnabled());

  fireEvent.click(reopenedConfirm);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(client.api.DELETE).toHaveBeenCalledTimes(4);
});
