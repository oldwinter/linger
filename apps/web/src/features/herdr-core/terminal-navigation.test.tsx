import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import { createMockClient, sampleTerminal } from "./terminal-test-fixtures";
import { expect, it, vi, afterEach } from "vitest";
import { desktopTerminalTarget } from "./terminal-navigation";

it("delivers a HUD target only to the specified tenant and computer", () => {
  const path = "/t/acme/terminal?computerId=one&address=build%2Ft2";
  expect(desktopTerminalTarget(path, "acme")).toEqual({
    computerId: "one",
    address: "build/t2",
  });
  expect(desktopTerminalTarget(path, "other")).toBeUndefined();
  expect(
    desktopTerminalTarget("/t/acme/terminal?address=t2", "acme"),
  ).toBeUndefined();
});

afterEach(cleanup);
function renderWithQuery(view: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(<QueryClientProvider client={client}>{view}</QueryClientProvider>);
}
it("does not replace a missing reminder with an unrelated terminal", async () => {
  const client = createMockClient();
  renderWithQuery(
    <HerdrCoreWorkbench
      computerId="comp-1"
      initialAddress="vanished"
      client={client}
    />,
  );
  await screen.findByText(/identity changed/);
  expect(client.readTerminal).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Take Over" })).toBeNull();
});

it("opens a task across room filters in observe mode and links it back", async () => {
  const onOpenWorkItem = vi.fn();
  const client = createMockClient({
    listTerminals: async () => ({
      machines: [],
      terminals: [
        sampleTerminal({ address: "other" }),
        sampleTerminal({
          address: "agent",
          labels: { "linger.work_item": "item-a" },
          status: { state: "blocked", app: "Codex" },
        }),
      ],
    }),
  });
  renderWithQuery(
    <HerdrCoreWorkbench
      computerId="comp-1"
      roomId="other"
      defaultWorkItemId="item-a"
      client={client}
      onOpenWorkItem={onOpenWorkItem}
    />,
  );
  await screen.findByText(/Output for agent/);
  expect(screen.queryByText(/Output for other/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
  expect(screen.getAllByText("Codex").length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("button", { name: "item-a" }));
  expect(onOpenWorkItem).toHaveBeenCalledWith("item-a");
});

it("launches a shell in one click from the zero-jargon launcher without requiring a path and supports coding assistant cards", async () => {
  const client = createMockClient();
  renderWithQuery(
    <HerdrCoreWorkbench computerId="comp-1" directOpen client={client} />,
  );
  const openTerminal = await screen.findByTestId("launcher-open-terminal");
  expect(openTerminal).toBeEnabled();
  expect(screen.queryByTestId("launch-project-cwd-required")).toBeNull();

  // Clicking Open Terminal launches immediately (defaults to user home, no cwd required).
  fireEvent.click(openTerminal);
  expect(client.launchTerminal).toHaveBeenCalledWith({ on: "local" });

  // Coding assistant cards (Claude Code / Codex / Pi) are directly available.
  expect(screen.getByTestId("launcher-agent-claude")).toBeVisible();
  expect(screen.getByTestId("launcher-agent-codex")).toBeVisible();
  expect(screen.getByTestId("launcher-agent-pi")).toBeVisible();
});
