import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Field } from "./field";

describe("Field", () => {
  it("prevents implicit form submit on Enter during IME composition", () => {
    const onKeyDown = vi.fn();
    render(
      <form onSubmit={(event) => event.preventDefault()}>
        <Field label="Title" onKeyDown={onKeyDown} />
      </form>,
    );

    const input = screen.getByLabelText("Title");

    const composingEvent = createEvent.keyDown(input, {
      isComposing: true,
      key: "Enter",
    });
    fireEvent(input, composingEvent);
    expect(composingEvent.defaultPrevented).toBe(true);
    expect(onKeyDown).not.toHaveBeenCalled();

    const keyCode229Event = createEvent.keyDown(input, {
      key: "Enter",
      keyCode: 229,
    });
    fireEvent(input, keyCode229Event);
    expect(keyCode229Event.defaultPrevented).toBe(true);
    expect(onKeyDown).not.toHaveBeenCalled();

    const normalEnter = createEvent.keyDown(input, { key: "Enter" });
    fireEvent(input, normalEnter);
    expect(normalEnter.defaultPrevented).toBe(false);
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });
});
