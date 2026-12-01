import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { RuntimeLogo } from "./runtime-logo";

describe("RuntimeLogo dark-mode monochrome markers", () => {
  it("marks monochrome Pi runtime SVG so Town Dark mode inverts it", () => {
    const { container } = render(
      <div>
        <RuntimeLogo type="pi" />
        <RuntimeLogo active={false} type="pi" />
      </div>,
    );

    const images = [...container.querySelectorAll("img")];
    expect(images).toHaveLength(2);
    for (const img of images) {
      expect(img).toHaveAttribute("data-brand-monochrome", "true");
    }
  });

  it("does not invert full-color runtime logos", () => {
    const { container } = render(
      <div>
        <RuntimeLogo type="claude" />
        <RuntimeLogo type="codex" />
        <RuntimeLogo type="antigravity" />
      </div>,
    );

    const images = [...container.querySelectorAll("img")];
    expect(images).toHaveLength(3);
    for (const img of images) {
      expect(img).not.toHaveAttribute("data-brand-monochrome");
    }
  });
});
