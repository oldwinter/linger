import { fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { describe, expect, it, vi } from "vitest";

import { AgentCreateMenu } from "./agent-create-menu";

describe("AgentCreateMenu", () => {
  it("offers Agent and Room creation", async () => {
    renderMenu({});

    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));

    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Create Agent",
      "Create Room",
    ]);
  });

  it("creates an Agent on this Computer without a placement choice", async () => {
    const onCreateAgent = vi.fn();
    renderMenu({ onCreateAgent });

    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Create Agent" }),
    );

    expect(onCreateAgent).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("places Import Package (.linger-agent.zip) right next to Create Agent when provided", async () => {
    const onCreateAgent = vi.fn();
    const onImportAgentPackage = vi.fn();
    renderMenu({ onCreateAgent, onImportAgentPackage });

    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));

    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Create Agent",
      "Import Package (.linger-agent.zip)",
      "Create Room",
    ]);

    fireEvent.click(
      screen.getByRole("menuitem", {
        name: "Import Package (.linger-agent.zip)",
      }),
    );

    expect(onImportAgentPackage).toHaveBeenCalledOnce();
    expect(onCreateAgent).not.toHaveBeenCalled();
  });
});

function renderMenu(overrides: Partial<Parameters<typeof AgentCreateMenu>[0]>) {
  const router = createMemoryRouter(
    [
      {
        element: (
          <AgentCreateMenu
            onCreateAgent={vi.fn()}
            onCreateRoom={vi.fn()}
            {...overrides}
          />
        ),
        path: "/",
      },
    ],
    { initialEntries: ["/"] },
  );
  render(<RouterProvider router={router} />);
}
