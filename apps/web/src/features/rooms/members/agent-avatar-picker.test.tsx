import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";

import { AgentAvatarEditor } from "./agent-avatar-picker";

function Harness({
  initialImage = "",
  initialKey = "figure:band_01:DA785A",
  uploads = true,
}: {
  initialImage?: string;
  initialKey?: string;
  uploads?: boolean;
}) {
  const [value, setValue] = useState(initialKey);
  const [image, setImage] = useState(initialImage);
  return (
    <>
      <AgentAvatarEditor
        image={image}
        onChange={setValue}
        onImageChange={uploads ? setImage : undefined}
        value={value}
      />
      <output data-testid="avatar-key">{value}</output>
    </>
  );
}

function avatarKey() {
  return screen.getByTestId("avatar-key").textContent;
}

describe("AgentAvatarEditor", () => {
  it("opens the characters from the avatar, each on its own background", async () => {
    render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "Choose avatar" }));
    const gallery = await screen.findByRole("radiogroup", { name: "Avatars" });
    expect(gallery).toHaveClass("grid-cols-5", "sm:grid-cols-9");
    expect(within(gallery).getAllByRole("radio")).toHaveLength(81);
    expect(
      within(gallery).getByRole("radio", { name: "Avatar 3" }),
    ).toHaveAttribute("aria-checked", "true");

    // A character comes with the background it was drawn on.
    fireEvent.click(within(gallery).getByRole("radio", { name: "Avatar 6" }));
    expect(avatarKey()).toBe("figure:band_02:C5AFDC");
    expect(
      screen.queryByRole("radiogroup", { name: "Avatars" }),
    ).not.toBeInTheDocument();
  });

  it("recolors the background behind the chosen character", () => {
    render(<Harness />);
    fireEvent.keyDown(
      screen.getByRole("slider", { name: "Avatar background color hue" }),
      { key: "ArrowRight", shiftKey: true },
    );
    expect(avatarKey()).toMatch(/^figure:band_01:[0-9A-F]{6}$/);
    expect(avatarKey()).not.toBe("figure:band_01:DA785A");
  });

  it("ends the gallery with an upload tile only where images can be stored", async () => {
    const { unmount } = render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Choose avatar" }));
    expect(
      await screen.findByRole("button", { name: "Upload image" }),
    ).toBeInTheDocument();
    unmount();

    render(<Harness uploads={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose avatar" }));
    await screen.findByRole("radiogroup", { name: "Avatars" });
    expect(
      screen.queryByRole("button", { name: "Upload image" }),
    ).not.toBeInTheDocument();
  });

  it("keeps an uploaded image framed by its background color", () => {
    render(
      <Harness
        initialImage="data:image/png;base64,AAAA"
        initialKey="image:FFFFFF"
      />,
    );
    const tile = screen
      .getByTestId("agent-avatar-hero")
      .querySelector<HTMLElement>(".agent-avatar-tile")!;
    expect(tile).toHaveAttribute("data-kind", "image");
    expect(tile.querySelector("img")).toHaveAttribute(
      "src",
      "data:image/png;base64,AAAA",
    );
    fireEvent.keyDown(
      screen.getByRole("slider", {
        name: "Avatar background color saturation and brightness",
      }),
      { key: "ArrowDown", shiftKey: true },
    );
    expect(avatarKey()).toMatch(/^image:/);
  });

  it("shows upload failure alert inside the open Choose avatar modal without duplicate alerts and clears on selection or close", async () => {
    const { container } = render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "Choose avatar" }));
    const galleryDialog = (
      await screen.findByRole("radiogroup", { name: "Avatars" })
    ).closest("dialog") as HTMLElement;
    expect(galleryDialog).not.toBeNull();

    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const unsupportedFile = new File(["not-an-image"], "notes.txt", {
      type: "text/plain",
    });
    fireEvent.change(fileInput, { target: { files: [unsupportedFile] } });

    const alert = await within(galleryDialog).findByRole("alert");
    expect(alert).toHaveTextContent(
      "This image could not be used. Try a JPEG, PNG, or WebP.",
    );
    // Only one alert exists in the DOM (inside the modal, not hidden behind it).
    expect(screen.getAllByRole("alert")).toHaveLength(1);

    // Selecting a valid preset clears the alert and closes the modal.
    fireEvent.click(
      within(galleryDialog).getByRole("radio", { name: "Avatar 2" }),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("radiogroup", { name: "Avatars" }),
    ).not.toBeInTheDocument();

    // Closing the modal after an upload error also clears the stale alert.
    fireEvent.click(screen.getByRole("button", { name: "Choose avatar" }));
    const reopenedDialog = (
      await screen.findByRole("radiogroup", { name: "Avatars" })
    ).closest("dialog") as HTMLElement;
    fireEvent.change(fileInput, { target: { files: [unsupportedFile] } });
    expect(await within(reopenedDialog).findByRole("alert")).toBeVisible();

    fireEvent.click(
      within(reopenedDialog).getByRole("button", { name: "Close" }),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
