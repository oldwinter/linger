import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { tenantRoomsQueryKey } from "../bootstrap-queries";
import { desktopPreviewMessages as m } from "../desktop-preview-window.messages";
import { videoHoverPreviewCoordinator as coordinator } from "../files/video-hover-preview-lingerx/hover-preview-coordinator";
import { GlanceLink, usePinnedGlance } from "./index";

function Pin() {
  const glance = usePinnedGlance("tenant", "r1");
  return <div {...glance.events}>Pinned{glance.card}</div>;
}

function dwell(ms = 350) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}
function enter(name: string) {
  fireEvent.pointerEnter(screen.getByText(name), { pointerType: "mouse" });
}

describe("Glance", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    coordinator.stopAll();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits 350ms, never requests a link and shares ownership with video", () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    render(
      <GlanceLink href="https://docs.example/work?private=true">
        Brief
      </GlanceLink>,
    );
    const stop = vi.fn();
    coordinator.claim({ id: "video", stop });
    enter("Brief");
    expect(stop).toHaveBeenCalledOnce();
    dwell(349);
    expect(screen.queryByRole("tooltip")).toBeNull();
    dwell(1);
    expect(screen.getByRole("tooltip")).toHaveTextContent("docs.example");
    expect(screen.getByRole("tooltip")).not.toHaveTextContent("private");
    act(() => coordinator.claim({ id: "second-video", stop }));
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("drops late IPC responses after switching targets and closes on Escape, scroll, wheel or leave", async () => {
    let finish!: (value: { ok: true; dataUrl: string }) => void;
    const read = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal("lingerDesktop", { previewLocalImage: read });
    render(
      <>
        <GlanceLink local href="/approved/a%20b.jpg">
          Image
        </GlanceLink>
        <GlanceLink href="https://demo.example">Link</GlanceLink>
      </>,
    );
    const link = screen.getByText("Link");
    enter("Image");
    dwell();
    expect(read).toHaveBeenCalledWith("/approved/a b.jpg");
    enter("Link");
    dwell();
    await act(async () =>
      finish({ ok: true, dataUrl: "data:image/png;base64,AQ==" }),
    );
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByRole("tooltip")).toHaveTextContent("demo.example");
    for (const close of [
      () => fireEvent.keyDown(window, { key: "Escape" }),
      () => fireEvent.scroll(document.body),
      () => fireEvent.wheel(document.body),
      () => fireEvent.pointerLeave(link),
    ]) {
      close();
      expect(screen.queryByRole("tooltip")).toBeNull();
      enter("Link");
      dwell();
    }
  });

  it.each([
    ["en", "New Agent", "New Agent"],
    ["zh-CN", "New Agent", zhCN.starterAgent.newAgentName],
    ["en", "Atlas", "Atlas"],
    ["zh-CN", "Atlas", "Atlas"],
    ["zh-CN", "", "Room A"],
  ] as const)(
    "shows and announces the pinned peer in %s for '%s'",
    async (language, stored, expected) => {
      await setLanguage(language);
      const client = new QueryClient();
      client.setQueryData(tenantRoomsQueryKey("tenant"), {
        items: [
          {
            id: "r1",
            kind: "direct",
            name: "Room A",
            direct_peer: { kind: "agent", display_name: stored },
            pinned_at: "today",
          },
        ],
      });
      render(
        <QueryClientProvider client={client}>
          <Pin />
        </QueryClientProvider>,
      );
      enter("Pinned");
      dwell();
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip).toHaveTextContent(expected);
      // jsdom treats the three spans as inline without the card's flex styles.
      expect(tooltip).toHaveAccessibleName(
        `${translate(m.pinned)}${expected}${translate(m.empty)}`,
      );
    },
  );

  it("uses cached pinned summaries and redacts unavailable paths without a desktop bridge", () => {
    const client = new QueryClient();
    client.setQueryData(tenantRoomsQueryKey("tenant"), {
      items: [
        {
          id: "r1",
          name: "Room A",
          pinned_at: "today",
          latest_message: { raw_message: "Cached note" },
        },
      ],
    });
    render(
      <QueryClientProvider client={client}>
        <Pin />
        <GlanceLink local href="/secret/folder/photo.png">
          Photo
        </GlanceLink>
      </QueryClientProvider>,
    );
    enter("Pinned");
    dwell();
    expect(screen.getByRole("tooltip")).toHaveTextContent("Room A");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Cached note");
    expect(client.isFetching()).toBe(0);
    enter("Photo");
    dwell();
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Image preview unavailable",
    );
    expect(screen.getByRole("tooltip")).not.toHaveTextContent("/secret/");
  });
});
