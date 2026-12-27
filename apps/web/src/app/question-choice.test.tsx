import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

it("keeps the full tap target for adjacent single-line question choices", () => {
  const styles = readFileSync(
    resolve(import.meta.dirname, "room-chat-surface.css"),
    "utf8",
  );
  render(
    <>
      <style>{styles}</style>
      <div className="card-flush-list">
        <button className="question-choice" type="button">
          First
        </button>
        <button className="question-choice" type="button">
          Second
        </button>
      </div>
    </>,
  );
  for (const choice of screen.getAllByRole("button")) {
    const style = getComputedStyle(choice);
    expect(style.minHeight).toBe("42px");
    expect(style.paddingTop).toBe("9px");
  }
});
