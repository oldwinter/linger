import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";

import { isLocalRuntimeType, RuntimeLogo } from "./runtime-logo";

const ALL_RUNTIMES: readonly TeamHubLocalRuntimeType[] = [
  "antigravity",
  "claude",
  "codex",
  "cursor",
  "dsh",
  "gemini",
  "hermes",
  "opencode",
  "pi",
];

const MONOCHROME_RUNTIMES: readonly TeamHubLocalRuntimeType[] = [
  "codex",
  "cursor",
  "opencode",
  "pi",
];

const COLOR_RUNTIMES: readonly TeamHubLocalRuntimeType[] = [
  "antigravity",
  "claude",
  "dsh",
  "gemini",
  "hermes",
];

describe("RuntimeLogo inline SVG library", () => {
  it("renders all 9 authoritative Harness Runtimes as offline inline SVGs", () => {
    const { container } = render(
      <div>
        {ALL_RUNTIMES.map((type) => (
          <RuntimeLogo key={type} size={15} type={type} />
        ))}
      </div>,
    );

    expect(container.querySelectorAll("img")).toHaveLength(0);
    const svgs = [...container.querySelectorAll("svg[data-runtime-logo]")];
    expect(svgs).toHaveLength(9);

    for (const type of ALL_RUNTIMES) {
      expect(isLocalRuntimeType(type)).toBe(true);
      const svg = container.querySelector(`svg[data-runtime-logo="${type}"]`);
      expect(svg).not.toBeNull();
      expect(svg).toHaveAttribute("viewBox", "0 0 24 24");
      expect(svg).toHaveAttribute("aria-hidden", "true");
      expect(svg).toHaveAttribute("focusable", "false");
      expect(svg).toHaveAttribute("width", "15");
      expect(svg).toHaveAttribute("height", "15");
      expect(svg?.querySelectorAll("path").length).toBeGreaterThan(0);
    }

    expect(isLocalRuntimeType("unknown-runtime")).toBe(false);
    expect(isLocalRuntimeType("")).toBe(false);
  });

  it("marks monochrome brands with data-brand-monochrome and currentColor without marking color brands", () => {
    const { container } = render(
      <div>
        {ALL_RUNTIMES.map((type) => (
          <RuntimeLogo key={type} type={type} />
        ))}
        <RuntimeLogo active={false} type="pi" />
      </div>,
    );

    for (const type of MONOCHROME_RUNTIMES) {
      const svgs = [
        ...container.querySelectorAll(`svg[data-runtime-logo="${type}"]`),
      ];
      expect(svgs.length).toBeGreaterThan(0);
      for (const svg of svgs) {
        expect(svg).toHaveAttribute("data-brand-monochrome", "true");
        const fills = [...svg.querySelectorAll("path")].map((p) =>
          p.getAttribute("fill"),
        );
        expect(fills.every((fill) => fill === "currentColor")).toBe(true);
      }
    }

    for (const type of COLOR_RUNTIMES) {
      const svg = container.querySelector(`svg[data-runtime-logo="${type}"]`);
      expect(svg).not.toBeNull();
      expect(svg).not.toHaveAttribute("data-brand-monochrome");
    }

    const inactivePi = container.querySelectorAll(
      'svg[data-runtime-logo="pi"]',
    )[1];
    expect(inactivePi?.getAttribute("class")).toContain("opacity-45");
    expect(inactivePi?.getAttribute("class")).toContain("grayscale");
  });

  it("namespaces SVG gradient IDs via useId so multiple Antigravity and Gemini icons never collide", () => {
    const { container } = render(
      <div>
        <RuntimeLogo type="antigravity" />
        <RuntimeLogo type="antigravity" />
        <RuntimeLogo type="gemini" />
        <RuntimeLogo type="gemini" />
      </div>,
    );

    const gradients = [
      ...container.querySelectorAll("linearGradient, radialGradient"),
    ];
    expect(gradients.length).toBe(6); // 2x (linear + radial) for antigravity + 2x linear for gemini
    const ids = gradients.map((node) => node.getAttribute("id"));
    expect(ids.every((id) => Boolean(id && id.length > 0))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);

    // Every url(#...) fill inside an SVG must point to a gradient defined in that same SVG.
    for (const svg of container.querySelectorAll("svg[data-runtime-logo]")) {
      const localIds = new Set(
        [...svg.querySelectorAll("linearGradient, radialGradient")].map((g) =>
          g.getAttribute("id"),
        ),
      );
      for (const path of svg.querySelectorAll("path")) {
        const fill = path.getAttribute("fill") ?? "";
        const match = /^url\(#(.+)\)$/u.exec(fill);
        if (match) {
          expect(localIds.has(match[1]!)).toBe(true);
        }
      }
    }
  });
});
