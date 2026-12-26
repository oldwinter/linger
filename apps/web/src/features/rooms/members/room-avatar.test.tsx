import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

import { RoomAvatar } from "./room-avatar";

function members(count: number): TeamHubActorRef[] {
  return Array.from({ length: count }, (_, index) => ({
    display_name: `Member ${index + 1}`,
    id: `actor-${index + 1}`,
    kind: index % 3 === 2 ? "agent" : "human",
    tenant_id: "tenant-a",
  }));
}

function mosaic(count: number, size?: "header" | "lg" | "nav") {
  const { container } = render(
    <RoomAvatar members={members(count)} size={size} />,
  );
  const avatar = container.querySelector<HTMLElement>(".room-avatar")!;
  const tiles = [
    ...avatar.querySelectorAll<HTMLElement>(
      ".room-avatar-tile, .room-avatar-more",
    ),
  ];
  return {
    avatar,
    faces: [...avatar.querySelectorAll(".room-avatar-tile [aria-label]")].map(
      (face) => face.getAttribute("aria-label"),
    ),
    more: avatar.querySelector(".room-avatar-more")?.textContent ?? null,
    positions: tiles.map((tile) => tile.getAttribute("data-position")),
    tiles,
  };
}

describe("RoomAvatar", () => {
  it("renders a non-overlapping Town mosaic across 1, 2, 3, and 4 members", () => {
    const one = mosaic(1);
    expect(one.avatar).toHaveAttribute("aria-hidden", "true");
    expect(one.avatar).toHaveAttribute("data-mosaic", "solo");
    expect(one.avatar).toHaveClass(
      "grid!",
      "overflow-hidden",
      "bg-app-surface",
    );
    expect(one.positions).toEqual(["solo"]);

    const two = mosaic(2);
    expect(two.avatar).toHaveAttribute("data-mosaic", "diagonal");
    expect(two.avatar).toHaveClass(
      "grid-cols-2",
      "grid-rows-2",
      "gap-0.5",
      "bg-app-surface-soft",
      "p-0.5",
    );
    expect(two.positions).toEqual(["tl", "br"]);
    expect(two.tiles[0]).toHaveClass(
      "col-start-1",
      "row-start-1",
      "rounded-[22%]!",
    );
    expect(two.tiles[1]).toHaveClass(
      "col-start-2",
      "row-start-2",
      "rounded-[22%]!",
    );

    const three = mosaic(3);
    expect(three.avatar).toHaveAttribute("data-mosaic", "grid");
    expect(three.avatar).toHaveClass("grid-cols-2", "grid-rows-2", "gap-px");
    expect(three.positions).toEqual(["left", "tr", "br"]);
    expect(three.tiles[0]).toHaveClass("row-span-2", "static!", "shadow-none!");

    const four = mosaic(4);
    expect(four.avatar).toHaveAttribute("data-mosaic", "grid");
    expect(four.positions).toEqual(["tl", "tr", "bl", "br"]);
    expect(four.faces).toEqual(
      members(4).map((member) => `${member.display_name} avatar`),
    );
    for (const tile of four.tiles) {
      expect(tile).toHaveClass("static!", "rounded-none!", "shadow-none!");
    }
  });

  it("counts the members it cannot show in the bottom-right tile", () => {
    const five = mosaic(5);
    expect(five.faces).toEqual([
      "Member 1 avatar",
      "Member 2 avatar",
      "Member 3 avatar",
    ]);
    expect(five.positions).toEqual(["tl", "tr", "bl", "br"]);
    expect(five.more).toBe("+2");
    expect(mosaic(9).more).toBe("+6");
    expect(mosaic(4).more).toBeNull();
  });

  it("preserves size variants on both populated and empty avatars", () => {
    expect(mosaic(2, "header").avatar).toHaveAttribute("data-size", "header");
    expect(mosaic(4, "lg").avatar).toHaveAttribute("data-size", "lg");
    const { container } = render(<RoomAvatar members={[]} size="lg" />);
    const empty = container.querySelector(".room-avatar-empty");
    expect(empty).toHaveAttribute("data-size", "lg");
    expect(empty).toHaveAttribute("aria-hidden", "true");
    expect(empty?.querySelector("svg")).not.toBeNull();
  });
});
