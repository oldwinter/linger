import { fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { describe, expect, it, vi } from "vitest";

import { AgentCreateMenu } from "./agent-create-menu";

describe("AgentCreateMenu", () => {
  it("offers Create Agent and Create Room with clear descriptions and without package import clutter", async () => {
    renderMenu({});

    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));

    const createAgent = await screen.findByRole("menuitem", {
      name: "Create Agent",
    });
    const createRoom = screen.getByRole("menuitem", {
      name: "Create Room",
    });
    expect(createAgent).toHaveAccessibleDescription(
      "Configure model, local runtime, skills, and permissions",
    );
    expect(createRoom).toHaveAccessibleDescription(
      "Collaborate with multiple Agents and people in one thread",
    );
    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(2);
    expect(
      items.some((item) => item.textContent?.includes(".linger-agent.zip")),
    ).toBe(false);
  });

  it("differentiates New helper from Create Agent and hosts sidebar organization actions", async () => {
    const onCreateHelper = vi.fn();
    const onCreateSection = vi.fn();
    const onOrganizeCrew = vi.fn();
    renderMenu({ onCreateHelper, onCreateSection, onOrganizeCrew });

    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));

    const newHelper = await screen.findByRole("menuitem", {
      name: "New helper",
    });
    expect(newHelper).toHaveAccessibleDescription(
      "Describe a goal in plain words for a ready-to-use helper",
    );
    const newSection = screen.getByTestId("sidebar-new-section-item");
    fireEvent.click(newSection);
    expect(onCreateSection).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    fireEvent.click(await screen.findByTestId("sidebar-organize-crew-item"));
    expect(onOrganizeCrew).toHaveBeenCalledOnce();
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
