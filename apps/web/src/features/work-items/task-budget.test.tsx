import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { TaskBudget } from "./task-budget";

const path = "/v0/tasks/{taskId}/budget";
type Budget = components["schemas"]["TaskBudget"];
const source = {
  task_id: "root",
  number: 23,
  tokens: 80,
  elapsed_ms: 2000,
  in_flight: 0,
  estimated_tokens: 0,
  unmetered: 0,
  paused: false,
};
const budget: Budget = {
  root_task_id: "root",
  revision: 0,
  unit: "tokens",
  limit: 0,
  state: "unlimited",
  sources: [source],
  used: 80,
  remaining: 0,
};
function mount(view: Budget, taskId = "root") {
  const runtime = createTestTeamHubRuntime();
  const save = vi.fn();
  runtime.server
    .on("GET", path, () => view)
    .on("PUT", path, ({ body, params }) => save(params.taskId, body));
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <TaskBudget taskId={taskId} tenantId="tenant-acme" />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return save;
}
afterEach(() => {
  cleanup();
  resetLanguageForTest();
});
describe("Task budget", () => {
  it("keeps the budget summary usable when the source list is null", async () => {
    mount({ ...budget, sources: null as never });

    fireEvent.click(await screen.findByText("Usage budget"));

    expect(screen.getByText("No limit")).toBeVisible();
    expect(screen.queryByText(/waiting/iu)).not.toBeInTheDocument();
  });

  it("opts in to seconds and selected sibling Tasks, including their prior usage", async () => {
    const save = mount({
      ...budget,
      candidates: [{ task_id: "sibling", number: 24, title: "Check results" }],
    });
    save.mockReturnValue({
      ...budget,
      state: "near_limit",
      unit: "seconds",
      limit: 10,
      used: 8,
      remaining: 2,
      revision: 1,
    });
    fireEvent.click(await screen.findByText("Usage budget"));
    fireEvent.click(screen.getByRole("checkbox", { name: "Check results" }));
    fireEvent.click(screen.getByRole("button", { name: "Seconds" }));
    const value = screen.getByRole("textbox");
    fireEvent.change(value, { target: { value: "-2" } });
    expect(screen.getByRole("button", { name: "Set budget" })).toBeDisabled();
    fireEvent.change(value, { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Set budget" }));
    expect(
      await screen.findByText("8 of 10 seconds used · 2 left"),
    ).toBeTruthy();
    expect(screen.getByRole("status")).toHaveTextContent("20% or less left");
    expect(save).toHaveBeenCalledWith("root", {
      expected_revision: 0,
      limit: 10,
      unit: "seconds",
      ended: false,
      include_task_ids: ["sibling"],
    });
  });
  it("separates estimates and sends an absolute top-up to the root before ending with confirmation", async () => {
    const exhausted: Budget = {
      ...budget,
      revision: 1,
      state: "exhausted",
      limit: 100,
      used: 110,
      sources: [
        source,
        {
          ...source,
          task_id: "child",
          number: 24,
          tokens: 30,
          in_flight: 1,
          estimated_tokens: 800,
          paused: true,
        },
      ],
    };
    const save = mount(exhausted, "child");
    const active: Budget = {
      ...exhausted,
      state: "active",
      limit: 150,
      remaining: 40,
      revision: 2,
      sources: exhausted.sources.map((s) => ({ ...s, paused: false })),
    };
    save
      .mockReturnValueOnce(active)
      .mockReturnValueOnce({ ...active, revision: 3, state: "ended" });
    fireEvent.click(await screen.findByText("Usage budget"));
    expect(screen.getByText("110 of 100 tokens used · 0 left")).toBeTruthy();
    expect(screen.getByText(/Estimated input: 800 tokens/)).toBeTruthy();
    const value = screen.getByRole("textbox");
    fireEvent.change(value, { target: { value: "10" } });
    expect(
      screen.getByRole("button", { name: "Add and resume" }),
    ).toBeDisabled();
    fireEvent.change(value, { target: { value: "50" } });
    fireEvent.click(screen.getByRole("button", { name: "Add and resume" }));
    await screen.findByText("110 of 150 tokens used · 40 left");
    expect(save).toHaveBeenCalledWith("root", {
      expected_revision: 1,
      limit: 150,
      unit: "tokens",
      ended: false,
    });
    fireEvent.click(screen.getByRole("button", { name: "End tasks" }));
    expect(save).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "End and stop" }));
    await screen.findByText("Budget ended");
    expect(save).toHaveBeenCalledWith("root", {
      expected_revision: 2,
      limit: 150,
      unit: "tokens",
      ended: true,
    });
  });
  it("keeps the amount after failure and lets the user retry", async () => {
    const save = mount(budget);
    save
      .mockReturnValueOnce(teamHubErrorResponse(409, "TASK_EXECUTION_CONFLICT"))
      .mockReturnValueOnce({
        ...budget,
        limit: 200,
        state: "active",
        revision: 1,
        remaining: 120,
      });
    fireEvent.click(await screen.findByText("Usage budget"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "200" } });
    fireEvent.click(screen.getByRole("button", { name: "Set budget" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("textbox")).toHaveValue("200");
    fireEvent.click(screen.getByRole("button", { name: "Set budget" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await screen.findByText("80 of 200 tokens used · 120 left");
  });
  it("localizes the paused state", async () => {
    await setLanguage("zh-CN");
    mount({
      ...budget,
      state: "exhausted",
      limit: 80,
      revision: 1,
      sources: [{ ...source, paused: true }],
    });
    const title = await screen.findByText(zhCN.taskBudget.title);
    expect(title.closest("summary")).toHaveAttribute(
      "data-voice-risk",
      "confirm",
    );
    fireEvent.click(title);
    expect(
      screen.getByRole("button", { name: zhCN.taskBudget.resume }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(screen.getByText(zhCN.taskBudget.paused)).toBeTruthy();
  });
});
