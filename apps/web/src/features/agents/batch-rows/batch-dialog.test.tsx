import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { clearAccountPreferenceKeys } from "@/lib/local-preference-keys";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import BatchDialog from "./batch-dialog";

const path = "/v0/tenants/{tenantId}/agents/{agentId}/batch-rows";
const click = async (name: string) =>
  fireEvent.click(await screen.findByRole("button", { name }));

afterEach(clearAccountPreferenceKeys);

function open(runtime: ReturnType<typeof createTestTeamHubRuntime>) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <BatchDialog
          accountId="owner"
          agentId="agent"
          tenantId="space"
          name="Editor"
          onClose={vi.fn()}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

it("requires explicit model and confirmation, sends mapped input only and retries just one failed row", async () => {
  clearAccountPreferenceKeys();
  const runtime = createTestTeamHubRuntime();
  const bodies: unknown[] = [];
  runtime.server
    .on("GET", path, () => ({ revision: 7, models: ["local"] }))
    .on("POST", path, ({ body }) => {
      bodies.push(body);
      return bodies.length === 2
        ? teamHubErrorResponse(503, "BATCH_ROW_REJECTED")
        : { result: "ready" };
    });
  const first = open(runtime);
  const select = await screen.findByRole("combobox", { name: "Local model" });
  fireEvent.change(screen.getByLabelText("Paste a table with headers"), {
    target: { value: "Ticket,Text\nA,one\nB,two\nC,three" },
  });
  await click("Text");
  const sample = screen.getByRole("button", { name: "Try first 2" });
  expect(sample).toBeDisabled();
  fireEvent.click(select);
  fireEvent.click(await screen.findByRole("option", { name: "local" }));
  expect(bodies).toEqual([]);
  fireEvent.click(sample);
  await screen.findByText("The model rejected this input.");
  expect(bodies).toEqual([
    { revision: 7, model: "local", prompt: "one" },
    { revision: 7, model: "local", prompt: "two" },
  ]);
  await click("Retry failed (1)");
  await screen.findByText(/2 of 3 complete/);
  expect(bodies).toHaveLength(3);
  expect(bodies[2]).toEqual(bodies[1]);
  await click("Confirm and run 1 more");
  await screen.findByText(/3 of 3 complete/);
  expect(bodies[3]).toEqual({ revision: 7, model: "local", prompt: "three" });
  expect(
    runtime.server
      .requestsTo("POST", path)
      .map((request) => request.headers.get("Idempotency-Key")?.slice(-3)),
  ).toEqual(["1.1", "2.1", "2.2", "3.1"]);
  first.unmount();
  runtime.server.on("GET", path, () => teamHubErrorResponse(403, "FORBIDDEN"));
  open(runtime);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Only the host owner",
  );
  expect(screen.queryByText("ready")).toBeNull();
  expect(bodies).toHaveLength(4);
});
