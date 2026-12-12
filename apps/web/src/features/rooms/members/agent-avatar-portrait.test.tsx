import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { figureKey, imageKey } from "./agent-avatar";
import { AgentAvatarPortrait } from "./agent-avatar-portrait";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("stays still at rest and enables CSS motion when active, held, or cheering", () => {
  vi.useFakeTimers();
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);

  const key = figureKey("beat_03");
  const { container, rerender } = render(
    <AgentAvatarPortrait avatarKey={key} />,
  );

  const tile = container.querySelector<HTMLElement>(".agent-avatar-tile")!;
  expect(tile).toHaveAttribute("data-kind", "figure");
  expect(tile).not.toHaveAttribute("data-motion");
  expect(tile.style.backgroundColor).toBe("rgb(43, 71, 111)");
  expect(tile.querySelector("img")).toHaveAttribute(
    "src",
    "/agent-avatars/beat_03.svg",
  );

  rerender(<AgentAvatarPortrait animate avatarKey={key} />);
  expect(tile).toHaveAttribute("data-motion", "pulse");

  rerender(<AgentAvatarPortrait avatarKey={key} hold />);
  expect(tile).toHaveAttribute("data-motion", "pulse");

  rerender(<AgentAvatarPortrait avatarKey={key} cheer={1} />);
  expect(tile).toHaveAttribute("data-motion", "pulse");
  act(() => {
    vi.advanceTimersByTime(1400);
  });
  expect(tile).not.toHaveAttribute("data-motion");
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("renders an uploaded image without figure motion", () => {
  const { container } = render(
    <AgentAvatarPortrait
      animate
      avatarKey={imageKey("#12AB34")}
      image="data:image/png;base64,AAAA"
      presentation="hero"
    />,
  );

  const tile = container.querySelector<HTMLElement>(".agent-avatar-tile")!;
  expect(tile).toHaveAttribute("data-kind", "image");
  expect(tile).toHaveAttribute("data-presentation", "hero");
  expect(tile).not.toHaveAttribute("data-motion");
  expect(tile.style.backgroundColor).toBe("rgb(18, 171, 52)");
  expect(tile.querySelector("img")).toHaveAttribute(
    "src",
    "data:image/png;base64,AAAA",
  );
});

it("falls back to the Agent's seeded mascot when a custom uploaded image fails to load", () => {
  const { container } = render(
    <AgentAvatarPortrait
      avatarKey={imageKey("#216A7A")}
      fallbackSeed="actor_custom_fallback_seed"
      image="/v0/tenants/t1/agents/a1/avatar-image?v=broken"
    />,
  );

  const img = container.querySelector("img")!;
  expect(img).toHaveAttribute(
    "src",
    "/v0/tenants/t1/agents/a1/avatar-image?v=broken",
  );
  act(() => {
    img.dispatchEvent(new Event("error"));
  });
  const tile = container.querySelector<HTMLElement>(".agent-avatar-tile")!;
  expect(tile).toHaveAttribute("data-kind", "figure");
  expect(tile.style.backgroundColor).toBe("rgb(33, 106, 122)");
  expect(tile.querySelector("img")?.getAttribute("src")).toMatch(
    /^\/agent-avatars\/(?:note|beat|band)_\d{2}\.svg$/u,
  );
});
