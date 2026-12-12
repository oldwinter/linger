import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AppLogo } from "./app-logo";

describe("AppLogo", () => {
  it("renders bundled local SVGs immediately without network requests for all 7 built-in connectors", () => {
    const builtins = [
      { appKey: "gmail", canonical: "gmail", name: "Gmail" },
      { appKey: "outlook", canonical: "outlook", name: "Outlook Mail" },
      {
        appKey: "google_calendar",
        canonical: "google_calendar",
        name: "Google Calendar",
      },
      { appKey: "github", canonical: "github", name: "GitHub" },
      { appKey: "notion", canonical: "notion", name: "Notion" },
      { appKey: "linear", canonical: "linear", name: "Linear" },
      { appKey: "slack", canonical: "slack", name: "Slack" },
    ] as const;

    for (const item of builtins) {
      const { container, unmount } = render(
        <AppLogo
          appKey={item.appKey}
          name={item.name}
          url={`https://logos.composio.dev/api/${item.appKey}`}
        />,
      );

      const logo = screen.getByRole("img", { name: `${item.name} icon` });
      expect(logo).toBeVisible();
      expect(logo).toHaveAttribute("data-builtin-logo", item.canonical);
      expect(logo.querySelector("svg")).not.toBeNull();
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("[data-logo-fallback]")).toBeNull();
      unmount();
    }
  });

  it("matches built-in connectors by normalized appKey, URL slug, or name without mis-matching Outlook Calendar", () => {
    const cases = [
      {
        canonical: "outlook",
        props: { appKey: "outlook_mail", name: "Work Mail" },
      },
      {
        canonical: "outlook",
        props: { name: "Microsoft Outlook" },
      },
      {
        canonical: "outlook",
        props: { name: "Outlook Mail" },
      },
      {
        canonical: "google_calendar",
        props: { appKey: "google-calendar", name: "Calendar" },
      },
      {
        canonical: "gmail",
        props: {
          name: "Inbox",
          url: "https://logos.composio.dev/api/gmail.svg",
        },
      },
    ] as const;

    for (const entry of cases) {
      const { container, unmount } = render(<AppLogo {...entry.props} />);
      expect(
        container.querySelector(`[data-builtin-logo="${entry.canonical}"]`),
      ).not.toBeNull();
      expect(container.querySelector("img")).toBeNull();
      unmount();
    }

    // Outlook Calendar is distinct from Outlook Mail and stays on the remote image path.
    const { container } = render(
      <AppLogo
        appKey="outlook_calendar"
        name="Outlook Calendar"
        url="https://logos.composio.dev/api/outlook_calendar"
      />,
    );
    expect(container.querySelector("[data-builtin-logo]")).toBeNull();
    expect(container.querySelector("img")).not.toBeNull();
  });

  it("uses currentColor on bundled GitHub and Notion marks for automatic Light and Dark contrast", () => {
    const { container, rerender } = render(
      <AppLogo appKey="github" name="GitHub" />,
    );
    const githubLogo = container.querySelector('[data-builtin-logo="github"]')!;
    expect(githubLogo).toHaveClass("text-foreground");
    expect(githubLogo.innerHTML).toContain('fill="currentColor"');

    rerender(<AppLogo appKey="notion" name="Notion" />);
    const notionLogo = container.querySelector('[data-builtin-logo="notion"]')!;
    expect(notionLogo).toHaveClass("text-foreground");
    expect(notionLogo.innerHTML).toContain("currentColor");
  });

  it("renders a clean monogram fallback immediately while an external logo is loading or stalled", () => {
    const { container } = render(
      <AppLogo name="Discord" url="https://logos.composio.dev/api/discord" />,
    );

    const fallback = screen.getByRole("img", { name: "Discord icon" });
    expect(fallback).toBeVisible();
    expect(fallback).toHaveTextContent("D");

    const image = container.querySelector("img");
    expect(image).not.toBeNull();
    expect(image).toHaveClass("opacity-0", "absolute", "inset-0");
  });

  it("reveals the external image and hides the fallback once loaded with valid dimensions", () => {
    const { container } = render(
      <AppLogo name="Figma" url="https://logos.composio.dev/api/figma" />,
    );

    const image = container.querySelector("img")!;
    Object.defineProperty(image, "naturalWidth", {
      configurable: true,
      value: 64,
    });
    fireEvent.load(image);

    expect(
      screen.queryByRole("img", { name: "Figma icon" }),
    ).not.toBeInTheDocument();
    expect(image).toHaveClass("opacity-100");
    expect(image).not.toHaveClass("absolute");
  });

  it("keeps the fallback and unmounts the broken image when loading fails or returns zero width", () => {
    const { container, rerender } = render(
      <AppLogo name="Calendly" url="https://logos.composio.dev/api/calendly" />,
    );

    fireEvent.error(container.querySelector("img")!);

    expect(screen.getByRole("img", { name: "Calendly icon" })).toBeVisible();
    expect(container.querySelector("img")).toBeNull();

    // Switching to another URL retries while showing the fallback until loaded.
    rerender(
      <AppLogo
        name="Calendly"
        url="https://logos.composio.dev/api/calendly-v2"
      />,
    );
    const nextImage = container.querySelector("img")!;
    Object.defineProperty(nextImage, "naturalWidth", {
      configurable: true,
      value: 0,
    });
    fireEvent.load(nextImage);

    expect(screen.getByRole("img", { name: "Calendly icon" })).toBeVisible();
    expect(container.querySelector("img")).toBeNull();
  });

  it("uses the vector icon fallback at small sizes or without a URL for non-bundled apps", () => {
    const { container } = render(<AppLogo name="Discord" size="sm" />);

    const fallback = screen.getByRole("img", { name: "Discord icon" });
    expect(fallback).toBeVisible();
    expect(fallback.querySelector("svg")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("marks remote dark monochrome brand logos for Town Dark inversion without inverting colorful remote logos", () => {
    const { container, rerender } = render(
      <AppLogo
        appKey="openai"
        name="OpenAI"
        url="https://logos.composio.dev/api/openai"
      />,
    );
    expect(container.querySelector("img")).toHaveAttribute(
      "data-brand-monochrome",
      "true",
    );

    // Also works when appKey is omitted and only the brand logo URL slug is known.
    rerender(
      <AppLogo name="Vercel" url="https://logos.composio.dev/api/vercel.svg" />,
    );
    expect(container.querySelector("img")).toHaveAttribute(
      "data-brand-monochrome",
      "true",
    );

    rerender(
      <AppLogo
        appKey="tavily"
        name="Tavily"
        url="data:image/svg+xml;base64,PHN2Zy8+"
      />,
    );
    expect(container.querySelector("img")).toHaveAttribute(
      "data-brand-monochrome",
      "true",
    );

    rerender(
      <AppLogo
        appKey="discord"
        name="Discord"
        url="https://logos.composio.dev/api/discord"
      />,
    );
    expect(container.querySelector("img")).not.toHaveAttribute(
      "data-brand-monochrome",
    );
  });
});
